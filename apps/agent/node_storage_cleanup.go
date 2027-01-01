package main

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Only these immutable Control Plane tags are in scope. The local Docker
// revision label must independently match the tag before considering deletion.
var platformStorageTag = regexp.MustCompile(`^ghcr\.io/annetbg-wq/rundea-(api|web):([0-9a-f]{40})$`)
var platformStorageSHA = regexp.MustCompile(`^[0-9a-f]{40}$`)
var storageContainerID = regexp.MustCompile(`^[0-9a-f]{64}$`)

type storagePlatformPolicy struct {
	RetainedRevisions []string `json:"retainedRevisions"`
	AvailableRevision string `json:"availableRevision,omitempty"`
}

type storageBuildResidue struct {
	CreatedAt string `json:"createdAt"`
	FinishedAt string `json:"finishedAt"`
	ExitCode int `json:"exitCode"`
}

type storageBuildCandidate struct {
	ID string `json:"id"`
	ImageID string `json:"imageId"`
	DeploymentID string `json:"deploymentId"`
	CreatedAt string `json:"createdAt"`
	FinishedAt string `json:"finishedAt"`
	ExitCode int `json:"exitCode"`
}

// Query only immutable image identity, revision label and creation time; never
// relay arbitrary image labels or environment. Missing metadata protects a tag.
func storagePlatformMetadata(ctx context.Context, run storageRunner, images []storageImage) {
	ids := []string{}
	seen := map[string]bool{}
	for _, im := range images {
		if platformStorageTag.MatchString(im.Tag) && !seen[im.ImageID] {
			ids = append(ids, im.ImageID)
			seen[im.ImageID] = true
		}
	}
	if len(ids) == 0 { return }
	out, err := run(ctx, append([]string{"image", "inspect", "--format", "{{.Id}}|{{.Created}}|{{with index .Config \"Labels\"}}{{index . \"org.opencontainers.image.revision\"}}{{end}}"}, ids...)...)
	if err != nil { return }
	rows, err := storageLines(out)
	if err != nil || len(rows)!=len(ids) { return }
	type meta struct { at, revision string }
	metadata := map[string]meta{}
	for _, row := range rows {
		f := strings.Split(row, "|")
		if len(f)!=3 || !seen[f[0]] { return }
		if _, exists:=metadata[f[0]];exists{return}
		if _, err:=time.Parse(time.RFC3339Nano,f[1]);err!=nil{return}
		metadata[f[0]]=meta{f[1],f[2]}
	}
	for i:=range images {
		m:=platformStorageTag.FindStringSubmatch(images[i].Tag)
		if m==nil{continue}
		v:=metadata[images[i].ImageID]
		if v.revision==m[2] && platformStorageSHA.MatchString(v.revision){
			images[i].PlatformRevision=v.revision
			images[i].PlatformCreatedAt=v.at
			images[i].PlatformProof="oci-label"
		}else if v.revision==""||v.revision=="<no value>"{
			// Record an old unlabeled identity, but do NOT make it a cleanup
			// candidate until explicitly verified against the registry.
			images[i].PlatformCreatedAt=v.at
			images[i].PlatformLegacyCandidate=true
		}
	}
}


type platformManifestConfig struct {
	Digest string `json:"digest"`
	MediaType string `json:"mediaType"`
}
type platformVerboseManifest struct {
	Ref string `json:"Ref"`
	Descriptor struct { Digest string `json:"digest"` } `json:"Descriptor"`
	SchemaV2Manifest *struct {
		SchemaVersion int `json:"schemaVersion"`
		Config platformManifestConfig `json:"config"`
	} `json:"SchemaV2Manifest"`
	OCIManifest *struct {
		SchemaVersion int `json:"schemaVersion"`
		Config platformManifestConfig `json:"config"`
	} `json:"OCIManifest"`
}

// Docker resolves the exact immutable tag in the canonical registry. The
// manifest's config digest must equal the complete local image ID. This works
// for a single-platform manifest or a verbose manifest-list response; missing
// or unsupported responses fail closed. No registry credentials are returned.
func platformManifestMatches(raw,tag,id string) bool {
	if !platformStorageTag.MatchString(tag)||!storageImageID.MatchString(id){return false}
	var manifests []platformVerboseManifest
	payload:=strings.TrimSpace(raw)
	if strings.HasPrefix(payload,"["){
		if json.Unmarshal([]byte(payload),&manifests)!=nil{return false}
	}else{
		var one platformVerboseManifest
		if json.Unmarshal([]byte(payload),&one)!=nil{return false}
		manifests=[]platformVerboseManifest{one}
	}
	if len(manifests)==0||len(manifests)>32{return false}
	repo,_,_:=strings.Cut(tag,":")
	for _,m:=range manifests{
		if !storageImageID.MatchString(m.Descriptor.Digest){continue}
		if m.Ref!=tag&&!strings.HasPrefix(m.Ref,tag+"@sha256:")&&!strings.HasPrefix(m.Ref,repo+"@sha256:"){continue}
		valid:=func(version int,config platformManifestConfig)bool{
			return version==2&&config.Digest==id&&
				(config.MediaType=="application/vnd.docker.container.image.v1+json"||config.MediaType=="application/vnd.oci.image.config.v1+json")
		}
		if m.SchemaV2Manifest!=nil&&valid(m.SchemaV2Manifest.SchemaVersion,m.SchemaV2Manifest.Config){return true}
		if m.OCIManifest!=nil&&valid(m.OCIManifest.SchemaVersion,m.OCIManifest.Config){return true}
	}
	return false
}

func verifyLegacyPlatformMetadata(ctx context.Context,run storageRunner,images []storageImage,exact map[string]string){
	attempts:=0
	for i:=range images{
		im:=&images[i]
		if ctx.Err()!=nil||attempts>=32{return}
		if !im.PlatformLegacyCandidate||im.PlatformRevision!=""||im.PlatformCreatedAt==""{continue}
		m:=platformStorageTag.FindStringSubmatch(im.Tag)
		if m==nil||!storageImageID.MatchString(im.ImageID){continue}
		if exact!=nil&&exact[im.Tag]!=im.ImageID{continue}
		attempts++
		probe,cancel:=context.WithTimeout(ctx,5*time.Second)
		out,err:=run(probe,"manifest","inspect","--verbose",im.Tag)
		cancel()
		if err==nil&&platformManifestMatches(out,im.Tag,im.ImageID){
			im.PlatformRevision=m[2]
			im.PlatformProof="registry-config-digest"
		}
	}
}

// Current and two actual successful predecessors must have complete, verified
// image pairs. Protect every tag with a referenced image, all unknown or newer
// tags, and any pending/available revision. Active Compose API/Web identities
// must match the current revision on THIS node.
func platformStorageCandidates(images []storageImage, containers []storageContainer, policy *storagePlatformPolicy) (map[string]string,error) {
	if policy==nil||len(policy.RetainedRevisions)!=3{return nil,errors.New("platform rollback history unavailable")}
	protected:=map[string]bool{}
	for _,rev:=range policy.RetainedRevisions{
		if !platformStorageSHA.MatchString(rev)||protected[rev]{return nil,errors.New("invalid protected platform revisions")}
		protected[rev]=true
	}
	if policy.AvailableRevision!=""{
		if !platformStorageSHA.MatchString(policy.AvailableRevision){return nil,errors.New("invalid available platform revision")}
		protected[policy.AvailableRevision]=true
	}
	byTag:=map[string]storageImage{}
	for _,im:=range images{byTag[im.Tag]=im}
	refs:=map[string]bool{}
	for _,c:=range containers{refs[c.ImageID]=true}
	var cutoff time.Time
	for _,rev:=range policy.RetainedRevisions{
		for _,role:=range []string{"api","web"}{
			im,ok:=byTag["ghcr.io/annetbg-wq/rundea-"+role+":"+rev]
			at,err:=time.Parse(time.RFC3339Nano,im.PlatformCreatedAt)
			if !ok||err!=nil||im.PlatformRevision!=rev{return nil,errors.New("protected platform image pair is missing or unverifiable")}
			if cutoff.IsZero()||at.Before(cutoff){cutoff=at}
			if rev==policy.RetainedRevisions[0]{
				matches:=0
				for _,c:=range containers{if c.Running&&c.PlatformRole==role&&c.ImageID==im.ImageID{matches++}}
				if matches!=1{return nil,errors.New("active platform pair does not match expected revision")}
			}
		}
	}
	result:=map[string]string{}
	for _,im:=range images{
		m:=platformStorageTag.FindStringSubmatch(im.Tag)
		if m==nil||protected[m[2]]||refs[im.ImageID]||im.PlatformRevision!=m[2]{continue}
		at,err:=time.Parse(time.RFC3339Nano,im.PlatformCreatedAt)
		if err==nil&&at.Before(cutoff){result[im.Tag]=im.ImageID}
	}
	return result,nil
}

// The Docker inspect projection is intentionally narrow; it never returns
// command lines, environment variables, mount paths or arbitrary labels.
// The fingerprint is only emitted for exited, unlabelled, mount-free,
// non-restarting containers whose configured image is the exact image ID.
const storageContainerBaseInspectFormat = `{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.Memory}}|{{index .Config.Labels "rundea.managed"}}`

const storageContainerInspectFormat = `{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.Memory}}|{{with index .Config "Labels"}}{{index . "rundea.managed"}}{{end}}|{{.State.Status}}|{{.State.ExitCode}}|{{.Created}}|{{.State.FinishedAt}}|{{.HostConfig.RestartPolicy.Name}}|{{if .Mounts}}{{len .Mounts}}{{else}}0{{end}}|{{with index .HostConfig "Binds"}}{{len .}}{{else}}0{{end}}|{{with index .HostConfig "VolumesFrom"}}{{len .}}{{else}}0{{end}}|{{with index .Config "Labels"}}{{len .}}{{else}}0{{end}}|{{with index .HostConfig "PortBindings"}}{{len .}}{{else}}0{{end}}|{{.Config.Image}}|{{.HostConfig.Privileged}}|{{.HostConfig.NetworkMode}}|{{.RestartCount}}|{{with index .Config "Volumes"}}{{len .}}{{else}}0{{end}}|{{with index .Config "Labels"}}{{index . "com.docker.compose.project"}}{{end}}|{{with index .Config "Labels"}}{{index . "com.docker.compose.service"}}{{end}}|{{with index .State "Health"}}{{index . "Status"}}{{end}}`

// Extended evidence is optional for the original diagnostic/cleanup path.
// Never replace a valid base inventory with incomplete extended metadata.
func enrichStorageContainers(ctx context.Context, run storageRunner, containers []storageContainer, ids []string, byID map[string]int) bool {
	out, err := run(ctx, append([]string{"inspect","--type","container","--format",storageContainerInspectFormat}, ids...)...)
	if err != nil { return false }
	lines, err := storageLines(out)
	if err != nil || len(lines) != len(ids) { return false }
	updated := append([]storageContainer{}, containers...)
	seen := map[string]bool{}
	now := time.Now()
	for _, line := range lines {
		f := strings.Split(line, "|")
		if len(f) != 23 { return false }
		i, ok := byID[f[0]]
		if !ok || seen[f[0]] { return false }
		seen[f[0]] = true
		c := &updated[i]
		memory, err := strconv.ParseUint(f[3],10,64)
		if err != nil || c.ID != f[0] || c.ImageID != f[1] || strconv.FormatBool(c.Running) != f[2] ||
			c.MemoryLimitBytes != memory || c.Managed != (f[4]=="true") { return false }
		parseStorageContainerDetails(c,f,now)
	}
	copy(containers,updated)
	return true
}

func parseStorageContainerDetails(c *storageContainer, f []string, now time.Time) {
	if len(f)!=23{return}
	// Bounded non-secret evidence explains why unknown stopped containers
	// are protected. Never relay configured image commands, environment,
	// labels, mount paths or container file contents.
	if regexp.MustCompile(`^[a-z]{1,24}package main

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Only these immutable Control Plane tags are in scope. The local Docker
// revision label must independently match the tag before considering deletion.
var platformStorageTag = regexp.MustCompile(`^ghcr\.io/annetbg-wq/rundea-(api|web):([0-9a-f]{40})$`)
var platformStorageSHA = regexp.MustCompile(`^[0-9a-f]{40}$`)
var storageContainerID = regexp.MustCompile(`^[0-9a-f]{64}$`)

type storagePlatformPolicy struct {
	RetainedRevisions []string `json:"retainedRevisions"`
	AvailableRevision string `json:"availableRevision,omitempty"`
}

type storageBuildResidue struct {
	CreatedAt string `json:"createdAt"`
	FinishedAt string `json:"finishedAt"`
	ExitCode int `json:"exitCode"`
}

type storageBuildCandidate struct {
	ID string `json:"id"`
	ImageID string `json:"imageId"`
	DeploymentID string `json:"deploymentId"`
	CreatedAt string `json:"createdAt"`
	FinishedAt string `json:"finishedAt"`
	ExitCode int `json:"exitCode"`
}

// Query only immutable image identity, revision label and creation time; never
// relay arbitrary image labels or environment. Missing metadata protects a tag.
func storagePlatformMetadata(ctx context.Context, run storageRunner, images []storageImage) {
	ids := []string{}
	seen := map[string]bool{}
	for _, im := range images {
		if platformStorageTag.MatchString(im.Tag) && !seen[im.ImageID] {
			ids = append(ids, im.ImageID)
			seen[im.ImageID] = true
		}
	}
	if len(ids) == 0 { return }
	out, err := run(ctx, append([]string{"image", "inspect", "--format", "{{.Id}}|{{.Created}}|{{with index .Config \"Labels\"}}{{index . \"org.opencontainers.image.revision\"}}{{end}}"}, ids...)...)
	if err != nil { return }
	rows, err := storageLines(out)
	if err != nil || len(rows)!=len(ids) { return }
	type meta struct { at, revision string }
	metadata := map[string]meta{}
	for _, row := range rows {
		f := strings.Split(row, "|")
		if len(f)!=3 || !seen[f[0]] { return }
		if _, exists:=metadata[f[0]];exists{return}
		if _, err:=time.Parse(time.RFC3339Nano,f[1]);err!=nil{return}
		metadata[f[0]]=meta{f[1],f[2]}
	}
	for i:=range images {
		m:=platformStorageTag.FindStringSubmatch(images[i].Tag)
		if m==nil{continue}
		v:=metadata[images[i].ImageID]
		if v.revision==m[2] && platformStorageSHA.MatchString(v.revision){
			images[i].PlatformRevision=v.revision
			images[i].PlatformCreatedAt=v.at
			images[i].PlatformProof="oci-label"
		}else if v.revision==""||v.revision=="<no value>"{
			// Record an old unlabeled identity, but do NOT make it a cleanup
			// candidate until explicitly verified against the registry.
			images[i].PlatformCreatedAt=v.at
			images[i].PlatformLegacyCandidate=true
		}
	}
}


type platformManifestConfig struct {
	Digest string `json:"digest"`
	MediaType string `json:"mediaType"`
}
type platformVerboseManifest struct {
	Ref string `json:"Ref"`
	Descriptor struct { Digest string `json:"digest"` } `json:"Descriptor"`
	SchemaV2Manifest *struct {
		SchemaVersion int `json:"schemaVersion"`
		Config platformManifestConfig `json:"config"`
	} `json:"SchemaV2Manifest"`
	OCIManifest *struct {
		SchemaVersion int `json:"schemaVersion"`
		Config platformManifestConfig `json:"config"`
	} `json:"OCIManifest"`
}

// Docker resolves the exact immutable tag in the canonical registry. The
// manifest's config digest must equal the complete local image ID. This works
// for a single-platform manifest or a verbose manifest-list response; missing
// or unsupported responses fail closed. No registry credentials are returned.
func platformManifestMatches(raw,tag,id string) bool {
	if !platformStorageTag.MatchString(tag)||!storageImageID.MatchString(id){return false}
	var manifests []platformVerboseManifest
	payload:=strings.TrimSpace(raw)
	if strings.HasPrefix(payload,"["){
		if json.Unmarshal([]byte(payload),&manifests)!=nil{return false}
	}else{
		var one platformVerboseManifest
		if json.Unmarshal([]byte(payload),&one)!=nil{return false}
		manifests=[]platformVerboseManifest{one}
	}
	if len(manifests)==0||len(manifests)>32{return false}
	repo,_,_:=strings.Cut(tag,":")
	for _,m:=range manifests{
		if !storageImageID.MatchString(m.Descriptor.Digest){continue}
		if m.Ref!=tag&&!strings.HasPrefix(m.Ref,tag+"@sha256:")&&!strings.HasPrefix(m.Ref,repo+"@sha256:"){continue}
		valid:=func(version int,config platformManifestConfig)bool{
			return version==2&&config.Digest==id&&
				(config.MediaType=="application/vnd.docker.container.image.v1+json"||config.MediaType=="application/vnd.oci.image.config.v1+json")
		}
		if m.SchemaV2Manifest!=nil&&valid(m.SchemaV2Manifest.SchemaVersion,m.SchemaV2Manifest.Config){return true}
		if m.OCIManifest!=nil&&valid(m.OCIManifest.SchemaVersion,m.OCIManifest.Config){return true}
	}
	return false
}

func verifyLegacyPlatformMetadata(ctx context.Context,run storageRunner,images []storageImage,exact map[string]string){
	attempts:=0
	for i:=range images{
		im:=&images[i]
		if ctx.Err()!=nil||attempts>=32{return}
		if !im.PlatformLegacyCandidate||im.PlatformRevision!=""||im.PlatformCreatedAt==""{continue}
		m:=platformStorageTag.FindStringSubmatch(im.Tag)
		if m==nil||!storageImageID.MatchString(im.ImageID){continue}
		if exact!=nil&&exact[im.Tag]!=im.ImageID{continue}
		attempts++
		probe,cancel:=context.WithTimeout(ctx,5*time.Second)
		out,err:=run(probe,"manifest","inspect","--verbose",im.Tag)
		cancel()
		if err==nil&&platformManifestMatches(out,im.Tag,im.ImageID){
			im.PlatformRevision=m[2]
			im.PlatformProof="registry-config-digest"
		}
	}
}

// Current and two actual successful predecessors must have complete, verified
// image pairs. Protect every tag with a referenced image, all unknown or newer
// tags, and any pending/available revision. Active Compose API/Web identities
// must match the current revision on THIS node.
func platformStorageCandidates(images []storageImage, containers []storageContainer, policy *storagePlatformPolicy) (map[string]string,error) {
	if policy==nil||len(policy.RetainedRevisions)!=3{return nil,errors.New("platform rollback history unavailable")}
	protected:=map[string]bool{}
	for _,rev:=range policy.RetainedRevisions{
		if !platformStorageSHA.MatchString(rev)||protected[rev]{return nil,errors.New("invalid protected platform revisions")}
		protected[rev]=true
	}
	if policy.AvailableRevision!=""{
		if !platformStorageSHA.MatchString(policy.AvailableRevision){return nil,errors.New("invalid available platform revision")}
		protected[policy.AvailableRevision]=true
	}
	byTag:=map[string]storageImage{}
	for _,im:=range images{byTag[im.Tag]=im}
	refs:=map[string]bool{}
	for _,c:=range containers{refs[c.ImageID]=true}
	var cutoff time.Time
	for _,rev:=range policy.RetainedRevisions{
		for _,role:=range []string{"api","web"}{
			im,ok:=byTag["ghcr.io/annetbg-wq/rundea-"+role+":"+rev]
			at,err:=time.Parse(time.RFC3339Nano,im.PlatformCreatedAt)
			if !ok||err!=nil||im.PlatformRevision!=rev{return nil,errors.New("protected platform image pair is missing or unverifiable")}
			if cutoff.IsZero()||at.Before(cutoff){cutoff=at}
			if rev==policy.RetainedRevisions[0]{
				matches:=0
				for _,c:=range containers{if c.Running&&c.PlatformRole==role&&c.ImageID==im.ImageID{matches++}}
				if matches!=1{return nil,errors.New("active platform pair does not match expected revision")}
			}
		}
	}
	result:=map[string]string{}
	for _,im:=range images{
		m:=platformStorageTag.FindStringSubmatch(im.Tag)
		if m==nil||protected[m[2]]||refs[im.ImageID]||im.PlatformRevision!=m[2]{continue}
		at,err:=time.Parse(time.RFC3339Nano,im.PlatformCreatedAt)
		if err==nil&&at.Before(cutoff){result[im.Tag]=im.ImageID}
	}
	return result,nil
}

// The Docker inspect projection is intentionally narrow; it never returns
// command lines, environment variables, mount paths or arbitrary labels.
// The fingerprint is only emitted for exited, unlabelled, mount-free,
// non-restarting containers whose configured image is the exact image ID.
const storageContainerBaseInspectFormat = `{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.Memory}}|{{index .Config.Labels "rundea.managed"}}`

const storageContainerInspectFormat = `{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.Memory}}|{{with index .Config "Labels"}}{{index . "rundea.managed"}}{{end}}|{{.State.Status}}|{{.State.ExitCode}}|{{.Created}}|{{.State.FinishedAt}}|{{.HostConfig.RestartPolicy.Name}}|{{if .Mounts}}{{len .Mounts}}{{else}}0{{end}}|{{with index .HostConfig "Binds"}}{{len .}}{{else}}0{{end}}|{{with index .HostConfig "VolumesFrom"}}{{len .}}{{else}}0{{end}}|{{with index .Config "Labels"}}{{len .}}{{else}}0{{end}}|{{with index .HostConfig "PortBindings"}}{{len .}}{{else}}0{{end}}|{{.Config.Image}}|{{.HostConfig.Privileged}}|{{.HostConfig.NetworkMode}}|{{.RestartCount}}|{{with index .Config "Volumes"}}{{len .}}{{else}}0{{end}}|{{with index .Config "Labels"}}{{index . "com.docker.compose.project"}}{{end}}|{{with index .Config "Labels"}}{{index . "com.docker.compose.service"}}{{end}}|{{with index .State "Health"}}{{index . "Status"}}{{end}}`

// Extended evidence is optional for the original diagnostic/cleanup path.
// Never replace a valid base inventory with incomplete extended metadata.
func enrichStorageContainers(ctx context.Context, run storageRunner, containers []storageContainer, ids []string, byID map[string]int) bool {
	out, err := run(ctx, append([]string{"inspect","--type","container","--format",storageContainerInspectFormat}, ids...)...)
	if err != nil { return false }
	lines, err := storageLines(out)
	if err != nil || len(lines) != len(ids) { return false }
	updated := append([]storageContainer{}, containers...)
	seen := map[string]bool{}
	now := time.Now()
	for _, line := range lines {
		f := strings.Split(line, "|")
		if len(f) != 23 { return false }
		i, ok := byID[f[0]]
		if !ok || seen[f[0]] { return false }
		seen[f[0]] = true
		c := &updated[i]
		memory, err := strconv.ParseUint(f[3],10,64)
		if err != nil || c.ID != f[0] || c.ImageID != f[1] || strconv.FormatBool(c.Running) != f[2] ||
			c.MemoryLimitBytes != memory || c.Managed != (f[4]=="true") { return false }
		parseStorageContainerDetails(c,f,now)
	}
	copy(containers,updated)
	return true
}

func parseStorageContainerDetails(c *storageContainer, f []string, now time.Time) {
	).MatchString(f[5]){c.StateStatus=f[5]}
	if v,err:=strconv.Atoi(f[6]);err==nil&&v>=0&&v<=255{c.ExitCode=&v}
	if v,err:=strconv.Atoi(f[10]);err==nil&&v>=0&&v<=1024{c.MountCount=&v}
	if _,err:=time.Parse(time.RFC3339Nano,f[7]);err==nil{c.CreatedAt=f[7]}
	if _,err:=time.Parse(time.RFC3339Nano,f[8]);err==nil{c.FinishedAt=f[8]}
	if c.Running && f[20]=="rundea-staging" && (f[21]=="api"||f[21]=="web") && f[22]=="healthy"{
		c.PlatformRole=f[21]
	}
	// Reject even unlabelled containers if there is any hint of persistent
	// state or runtime ownership. Unknown historical containers remain protected.
	if c.Running||c.Managed||f[5]!="exited"||(f[9]!="no"&&f[9]!="")||
		f[10]!="0"||f[11]!="0"||f[12]!="0"||f[13]!="0"||f[14]!="0"||
		f[16]!="false"||(f[17]!="default"&&f[17]!="bridge")||f[18]!="0"||f[19]!="0"||
		(f[15]!=c.ImageID&&"sha256:"+f[15]!=c.ImageID)||c.MemoryLimitBytes==0||c.MemoryLimitBytes>buildMemoryLimitBytes{return}
	exitCode,err:=strconv.Atoi(f[6])
	created,createdErr:=time.Parse(time.RFC3339Nano,f[7])
	finished,finishedErr:=time.Parse(time.RFC3339Nano,f[8])
	if err!=nil||exitCode<=0||exitCode>255||createdErr!=nil||finishedErr!=nil||finished.Before(created)||now.Sub(finished)<15*time.Minute{return}
	c.BuildResidue=&storageBuildResidue{CreatedAt:f[7],FinishedAt:f[8],ExitCode:exitCode}
}

func matchStorageBuildCandidate(c storageContainer, candidate storageBuildCandidate) bool {
	return storageContainerID.MatchString(candidate.ID)&&storageImageID.MatchString(candidate.ImageID)&&
		metricDeploymentIDPattern.MatchString(candidate.DeploymentID)&&c.ID==candidate.ID&&c.ImageID==candidate.ImageID&&
		c.BuildResidue!=nil&&c.BuildResidue.CreatedAt==candidate.CreatedAt&&c.BuildResidue.FinishedAt==candidate.FinishedAt&&c.BuildResidue.ExitCode==candidate.ExitCode
}

func recheckStorageBuildCandidate(ctx context.Context,run storageRunner,candidate storageBuildCandidate) bool {
	if !storageContainerID.MatchString(candidate.ID){return false}
	out,err:=run(ctx,"inspect","--type","container","--format",storageContainerInspectFormat,candidate.ID)
	if err!=nil{return false}
	f:=strings.Split(out,"|")
	if len(f)!=23||f[0]!=candidate.ID||f[1]!=candidate.ImageID||f[2]!="false"{return false}
	memory,err:=strconv.ParseUint(f[3],10,64)
	if err!=nil{return false}
	c:=storageContainer{ID:f[0],ImageID:f[1],Managed:f[4]=="true",MemoryLimitBytes:memory}
	parseStorageContainerDetails(&c,f,time.Now())
	return matchStorageBuildCandidate(c,candidate)
}
