package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const maxStorageRows = 1024
const maxStorageOutput = 512 * 1024

var storageImageID = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
var storageTag = regexp.MustCompile(`^rundea/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):build$`)

type storageCandidate struct {
	Tag string `json:"tag"`
	ImageID string `json:"imageId"`
}
type storageImage struct {
	Tag string `json:"tag"`
	ImageID string `json:"imageId"`
	Size string `json:"size"`
	PlatformRevision string `json:"platformRevision,omitempty"`
	PlatformCreatedAt string `json:"platformCreatedAt,omitempty"`
	PlatformProof string `json:"platformProof,omitempty"`
	PlatformLegacyCandidate bool `json:"platformLegacyCandidate,omitempty"`
}
type storageContainer struct {
	ID string `json:"id"`
	ImageID string `json:"imageId"`
	Name string `json:"name"`
	Running bool `json:"running"`
	MemoryLimitBytes uint64 `json:"memoryLimitBytes"`
	MemoryUsageBytes *uint64 `json:"memoryUsageBytes,omitempty"`
	WritableSize string `json:"writableSize"`
	Managed bool `json:"managed"`
	PlatformRole string `json:"platformRole,omitempty"`
	BuildResidue *storageBuildResidue `json:"buildResidue,omitempty"`
	StateStatus string `json:"stateStatus,omitempty"`
	ExitCode *int `json:"exitCode,omitempty"`
	MountCount *int `json:"mountCount,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
	FinishedAt string `json:"finishedAt,omitempty"`
}
type storageSummary struct {
	Type string `json:"Type"`
	TotalCount string `json:"TotalCount"`
	Active string `json:"Active"`
	Size string `json:"Size"`
	Reclaimable string `json:"Reclaimable"`
}
type storageVolume struct {
	Name string `json:"name"`
	Links string `json:"links"`
	Size string `json:"size"`
}
type nodeStorageSnapshot struct {
	Disk nodeDiskMetricSample `json:"disk"`
	MemoryTotalBytes uint64 `json:"memoryTotalBytes"`
	MemoryAvailableBytes uint64 `json:"memoryAvailableBytes"`
	ManagedCommittedBytes uint64 `json:"managedCommittedBytes"`
	SystemReserveBytes uint64 `json:"systemReserveBytes"`
	BuildHeadroomBytes uint64 `json:"buildHeadroomBytes"`
	Summary []storageSummary `json:"summary"`
	Images []storageImage `json:"images"`
	Containers []storageContainer `json:"containers"`
	Volumes []storageVolume `json:"volumes"`
	RetainedDeploymentIDs []string `json:"retainedDeploymentIds"`
	CleanupInventoryComplete bool `json:"cleanupInventoryComplete"`
	InventoryWarnings []string `json:"inventoryWarnings"`
	ExtendedCleanupSupported bool `json:"extendedCleanupSupported"`
	WorkdirKiB map[string]uint64 `json:"workdirKiB"`
}
type nodeStorageCommand struct {
	Type string `json:"type"`
	RequestID string `json:"requestId"`
	Action string `json:"action"`
	InventoryVersion int `json:"inventoryVersion,omitempty"`
	HostSpec *hostMaintenanceSpec `json:"hostSpec,omitempty"`
	HostFingerprint string `json:"hostFingerprint,omitempty"`
	Candidates []storageCandidate `json:"candidates,omitempty"`
	PruneBuildCache bool `json:"pruneBuildCache,omitempty"`
	VerifyLegacyPlatformImages bool `json:"verifyLegacyPlatformImages,omitempty"`
	CacheFingerprint string `json:"cacheFingerprint,omitempty"`
	PlatformPolicy *storagePlatformPolicy `json:"platformPolicy,omitempty"`
	PlatformCandidates []storageCandidate `json:"platformCandidates,omitempty"`
	BuildCandidates []storageBuildCandidate `json:"buildCandidates,omitempty"`
}

type storageRunner func(context.Context, ...string) (string, error)

type limitedStorageBuffer struct { buf bytes.Buffer }
func (b *limitedStorageBuffer) String() string { return b.buf.String() }
func (b *limitedStorageBuffer) Write(p []byte) (int,error) {
	if b.buf.Len()+len(p)>maxStorageOutput { return 0, errors.New("storage command output limit exceeded") }
	return b.buf.Write(p)
}

func storageDocker(ctx context.Context, args ...string) (string,error) {
	cmd:=exec.CommandContext(ctx,"docker",args...)
	var output limitedStorageBuffer
	cmd.Stdout=&output
	// Never relay Docker stderr or inspect environment variables.
	if err:=cmd.Run(); err!=nil { return "",errors.New("Docker storage command failed or exceeded bounds") }
	return strings.TrimSpace(output.String()),nil
}

func storageLines(value string) ([]string,error) {
	if value=="" { return []string{},nil }
	lines:=strings.Split(strings.TrimSpace(value),"\n")
	if len(lines)>maxStorageRows { return nil,errors.New("storage listing exceeds safe row limit") }
	return lines,nil
}

func storageMemoryAvailable() (uint64,error) {
	b,err:=os.ReadFile("/proc/meminfo"); if err!=nil { return 0,err }
	for _,line:=range strings.Split(string(b),"\n") {
		f:=strings.Fields(line)
		if len(f)==3 && f[0]=="MemAvailable:" && f[2]=="kB" {
			n,e:=strconv.ParseUint(f[1],10,64); if e!=nil || n>maxSafeMetricCounter/1024 { return 0,errors.New("invalid available memory") }
			return n*1024,nil
		}
	}
	return 0,errors.New("available memory not reported")
}

func storageImages(ctx context.Context, run storageRunner) ([]storageImage,error) {
	// The default listing includes tagged images and top-level dangling images.
	// --all also expands intermediate build layers, which are not individually
	// removable deployment tags and can overwhelm the operator inventory.
	out,err:=run(ctx,"image","ls","--no-trunc","--format","{{.ID}}|{{.Repository}}|{{.Tag}}|{{.Size}}"); if err!=nil{return nil,err}
	lines,err:=storageLines(out);if err!=nil{return nil,err}
	result:=make([]storageImage,0,len(lines))
	for _,line:=range lines {
		f:=strings.Split(line,"|")
		if len(f)!=4 || !storageImageID.MatchString(f[0]) || len(f[1])+len(f[2])>256 || len(f[3])>40 { return nil,errors.New("invalid Docker image inventory row") }
		result=append(result,storageImage{Tag:f[1]+":"+f[2],ImageID:f[0],Size:f[3]})
	}
	storagePlatformMetadata(ctx,run,result)
	return result,nil
}

func storageContainers(ctx context.Context,run storageRunner, withStats bool) ([]storageContainer,bool,error) {
	out,err:=run(ctx,"ps","-a","--no-trunc","--size","--format","{{.ID}}|{{.Names}}|{{.Size}}");if err!=nil{return nil,false,err}
	lines,err:=storageLines(out);if err!=nil{return nil,false,err}
	result:=make([]storageContainer,0,len(lines))
	var ids []string
	for _,line:=range lines {
		f:=strings.Split(line,"|")
		if len(f)!=3 || !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(f[0]) || len(f[1])>128 || len(f[2])>128 {return nil,false,errors.New("invalid Docker container inventory row")}
		ids=append(ids,f[0])
		result=append(result,storageContainer{ID:f[0],Name:f[1],WritableSize:f[2]})
	}
	if len(ids)==0{return result,true,nil}
	args:=[]string{"inspect","--type","container","--format",storageContainerBaseInspectFormat}
	out,err=run(ctx,append(args,ids...)...);if err!=nil{return nil,false,err}
	inspections,err:=storageLines(out);if err!=nil||len(inspections)!=len(ids){return nil,false,errors.New("incomplete Docker container inspection")}
	byID:=map[string]int{};for i,id:=range ids{byID[id]=i}
	seen:=map[string]bool{}
	for _,line:=range inspections {
		f:=strings.Split(line,"|")
		if len(f)!=5||!storageImageID.MatchString(f[1])||(f[2]!="true"&&f[2]!="false"){return nil,false,errors.New("invalid Docker container inspection")}
		i,ok:=byID[f[0]];if !ok||seen[f[0]]{return nil,false,errors.New("unexpected Docker container inspection")}
		seen[f[0]]=true
		memory,e:=strconv.ParseUint(f[3],10,64);if e!=nil||memory>maxSafeMetricCounter{return nil,false,errors.New("invalid Docker memory limit")}
		result[i].ImageID=f[1];result[i].Running=f[2]=="true";result[i].MemoryLimitBytes=memory;result[i].Managed=f[4]=="true"
	}
	extendedOK:=enrichStorageContainers(ctx,run,result,ids,byID)
	if withStats {
		var active []string;for _,c:=range result{if c.Running{active=append(active,c.ID)}}
		if len(active)>0 {
			args:=[]string{"stats","--no-stream","--no-trunc","--format","{{.ID}}|{{.MemUsage}}"}
			out,e:=run(ctx,append(args,active...)...)
			if e==nil {
				stats,e:=storageLines(out);if e==nil {for _,line:=range stats {
					f:=strings.Split(line,"|");if len(f)!=2{continue};i,ok:=byID[f[0]];if !ok{continue}
					used,_,e:=parseDockerPair(f[1]);if e==nil&&used<=maxSafeMetricCounter{result[i].MemoryUsageBytes=&used}
				}}
			}
		}
	}
	return result,extendedOK,nil
}

func storageSummaries(ctx context.Context,run storageRunner) ([]storageSummary,error) {
	out,err:=run(ctx,"system","df","--format","{{json .}}");if err!=nil{return nil,err}
	lines,err:=storageLines(out);if err!=nil{return nil,err}
	result:=make([]storageSummary,0,len(lines))
	for _,line:=range lines {
		var row storageSummary
		if json.Unmarshal([]byte(line),&row)!=nil || len(row.Type)>40 || len(row.Size)>40 || len(row.Reclaimable)>80 || len(row.TotalCount)>20 || len(row.Active)>20 {return nil,errors.New("invalid Docker usage summary")}
		result=append(result,row)
	}
	return result,nil
}

// Docker's verbose df has no stable per-volume JSON format. Parse only the
// explicitly delimited volume section; never return raw output (container
// command lines may contain secrets). Unsupported formats return no rows.
func parseStorageVolumes(output string) []storageVolume {
	result:=[]storageVolume{}
	inSection:=false
	for _,line:=range strings.Split(output,"\n") {
		line=strings.TrimSpace(line)
		if line=="Local Volumes space usage:" {inSection=true;continue}
		if !inSection{continue}
		if strings.HasSuffix(line,"space usage:") || strings.HasPrefix(line,"Build cache usage:") {break}
		if line==""||strings.HasPrefix(line,"VOLUME NAME"){continue}
		f:=strings.Fields(line)
		if len(f)!=3||len(f[0])>128||len(f[1])>20||len(f[2])>40 {return []storageVolume{}}
		if _,err:=strconv.ParseUint(f[1],10,64);err!=nil {return []storageVolume{}}
		if len(result)>=maxStorageRows{return []storageVolume{}}
		result=append(result,storageVolume{Name:f[0],Links:f[1],Size:f[2]})
	}
	return result
}

func storageProtected(cfg config) (map[string]bool,error) {
	protected:=map[string]bool{}
	artifactRetentionMu.Lock()
	state,err:=loadArtifactRetentionState(cfg)
	artifactRetentionMu.Unlock()
	if err!=nil{return nil,err}
	for _,ids:=range state.Services{for _,id:=range ids {protected[strings.ToLower(id)]=true}}
	router,err:=loadRuntimeRouterState(cfg);if err!=nil{return nil,err}
	for _,route:=range router.Routes{protected[strings.ToLower(route.DeploymentID)]=true}
	if len(protected)>maxStorageRows{return nil,errors.New("protected deployment inventory exceeds safe limit")}
	return protected,nil
}

func storageSnapshot(ctx context.Context,cfg config,run storageRunner) (nodeStorageSnapshot,error) {
	var s nodeStorageSnapshot
	root,err:=run(ctx,"info","--format","{{.DockerRootDir}}");if err!=nil||!filepath.IsAbs(root)||strings.ContainsAny(root,"\r\n\x00"){return s,errors.New("Docker root filesystem unavailable")}
	s.Disk,err=sampleNodeDisk(root,time.Now());if err!=nil{return s,err}
	s.MemoryTotalBytes,err=nodeTotalMemoryBytes();if err!=nil{return s,err}
	s.MemoryAvailableBytes,err=storageMemoryAvailable();if err!=nil{return s,err}
	s.ManagedCommittedBytes,err=runningManagedBackendMemoryBytes(ctx);if err!=nil{return s,err}
	s.SystemReserveBytes=systemReserveBytes(s.MemoryTotalBytes)
	if s.MemoryTotalBytes>s.ManagedCommittedBytes+s.SystemReserveBytes{s.BuildHeadroomBytes=s.MemoryTotalBytes-s.ManagedCommittedBytes-s.SystemReserveBytes}
	s.Summary,err=storageSummaries(ctx,run);if err!=nil{return s,err}
	// A large or unavailable detail section must not hide physical disk/RAM or
	// the aggregate Docker usage. Mark partial evidence explicitly; never use
	// it to approve deletion.
	s.CleanupInventoryComplete=true
	s.InventoryWarnings=[]string{}
	s.Images,err=storageImages(ctx,run)
	if err!=nil{s.Images=[]storageImage{};s.markIncomplete("images: "+err.Error())}
	s.Containers,s.ExtendedCleanupSupported,err=storageContainers(ctx,run,true)
	if err!=nil{s.Containers=[]storageContainer{};s.markIncomplete("containers: "+err.Error())}else if !s.ExtendedCleanupSupported{s.InventoryWarnings=append(s.InventoryWarnings,"extended container evidence unavailable; extended cleanup is blocked")}
	s.Volumes=[]storageVolume{}
	if out,e:=run(ctx,"system","df","--verbose");e==nil{
		s.Volumes=parseStorageVolumes(out)
		for _,row:=range s.Summary{
			if row.Type=="Local Volumes"{
				count,parseErr:=strconv.Atoi(row.TotalCount)
				if parseErr!=nil||count!=len(s.Volumes){s.InventoryWarnings=append(s.InventoryWarnings,"volume details unavailable or incomplete; aggregate usage is shown")}
			}
		}
	}else{s.InventoryWarnings=append(s.InventoryWarnings,"volume details unavailable; aggregate usage is shown")}
	protected,err:=storageProtected(cfg)
	s.RetainedDeploymentIDs=[]string{}
	if err!=nil{s.markIncomplete("retained deployment details unavailable")}else{for id:=range protected {s.RetainedDeploymentIDs=append(s.RetainedDeploymentIDs,id)}}
	s.WorkdirKiB=map[string]uint64{}
	for _,name:=range []string{"deployments","addons","runtime-router"} {
		path:=filepath.Join(cfg.WorkDir,name);if _,e:=os.Stat(path);e!=nil{continue}
		var output limitedStorageBuffer
		cmd:=exec.CommandContext(ctx,"du","-skx","--",path);cmd.Stdout=&output
		if cmd.Run()==nil {f:=strings.Fields(output.String());if len(f)>0 {if n,e:=strconv.ParseUint(f[0],10,64);e==nil&&n<=maxSafeMetricCounter{s.WorkdirKiB[name]=n}}}
	}
	s.boundDetails()
	return s,nil
}

func (s *nodeStorageSnapshot) markIncomplete(warning string) {
	s.CleanupInventoryComplete=false
	s.InventoryWarnings=append(s.InventoryWarnings,warning)
}

func (s *nodeStorageSnapshot) boundDetails() {
	payload,err:=json.Marshal(s)
	// Leave room for the WebSocket response envelope.
	if err==nil&&len(payload)<=maxStorageOutput-1024{return}
	s.Images=[]storageImage{}
	s.Containers=[]storageContainer{}
	s.Volumes=[]storageVolume{}
	s.RetainedDeploymentIDs=[]string{}
	s.markIncomplete("combined inventory exceeded safe response size; aggregate usage is shown")
}

func safeStorageCandidates(candidates []storageCandidate, images []storageImage, containers []storageContainer, protected map[string]bool) error {
	if len(candidates)>64{return errors.New("too many cleanup candidates")}
	byTag:=map[string]string{};for _,image:=range images{byTag[image.Tag]=image.ImageID}
	referenced:=map[string]bool{};for _,container:=range containers{referenced[container.ImageID]=true}
	seen:=map[string]bool{}
	for _,c:=range candidates {
		match:=storageTag.FindStringSubmatch(c.Tag)
		if match==nil||!storageImageID.MatchString(c.ImageID)||seen[c.Tag]{return errors.New("invalid cleanup candidate")}
		seen[c.Tag]=true
		if protected[match[1]]||referenced[c.ImageID]||byTag[c.Tag]!=c.ImageID{return errors.New("cleanup plan is stale or references protected storage")}
	}
	return nil
}

func storageCacheFingerprint(summary []storageSummary) string {
	for _,row:=range summary{if row.Type=="Build Cache"{return row.TotalCount+"|"+row.Active+"|"+row.Size+"|"+row.Reclaimable}}
	return ""
}

func applyNodeStorage(ctx context.Context,cfg config,cmd nodeStorageCommand,run storageRunner) (map[string]any,error) {
	// Caller holds runtimeMu; any concurrent deployment, rollback or runtime
	// mutation is rejected. Reinspect before the first removal; never force rm.
	images,err:=storageImages(ctx,run);if err!=nil{return nil,err}
	containers,extendedOK,err:=storageContainers(ctx,run,false);if err!=nil{return nil,err}
	if !extendedOK&&(len(cmd.PlatformCandidates)>0||len(cmd.BuildCandidates)>0){return nil,errors.New("extended container evidence unavailable")}
	protected,err:=storageProtected(cfg);if err!=nil{return nil,err}
	if len(cmd.Candidates)+len(cmd.PlatformCandidates)+len(cmd.BuildCandidates)>64{return nil,errors.New("too many cleanup candidates")}
	if err=safeStorageCandidates(cmd.Candidates,images,containers,protected);err!=nil{return nil,err}
	if len(cmd.PlatformCandidates)>0{
		if cmd.VerifyLegacyPlatformImages{
			exact:=map[string]string{}
			for _,c:=range cmd.PlatformCandidates{exact[c.Tag]=c.ImageID}
			// Previously confirmed rollback tags may themselves predate OCI
			// labels. Verify their exact registry identities as well.
			if cmd.PlatformPolicy!=nil{
				for _,rev:=range cmd.PlatformPolicy.RetainedRevisions{
					for _,im:=range images{if m:=platformStorageTag.FindStringSubmatch(im.Tag);m!=nil&&m[2]==rev{exact[im.Tag]=im.ImageID}}
				}
			}
			probe,cancel:=context.WithTimeout(ctx,25*time.Second)
			verifyLegacyPlatformMetadata(probe,run,images,exact)
			cancel()
		}
		allowed,e:=platformStorageCandidates(images,containers,cmd.PlatformPolicy);if e!=nil{return nil,e}
		seen:=map[string]bool{}
		for _,c:=range cmd.PlatformCandidates{
			if !storageImageID.MatchString(c.ImageID)||allowed[c.Tag]!=c.ImageID||seen[c.Tag]{return nil,errors.New("stale or protected platform cleanup candidate")}
			seen[c.Tag]=true
		}
	}
	seenBuild:=map[string]bool{}
	for _,candidate:=range cmd.BuildCandidates{
		matched:=false
		for _,c:=range containers{if matchStorageBuildCandidate(c,candidate){matched=true;break}}
		if !matched||seenBuild[candidate.ID]{return nil,errors.New("stale or protected build container")}
		seenBuild[candidate.ID]=true
	}
	if cmd.PruneBuildCache {
		summary,e:=storageSummaries(ctx,run);if e!=nil{return nil,e}
		if cmd.CacheFingerprint==""||storageCacheFingerprint(summary)!=cmd.CacheFingerprint{return nil,errors.New("build cache changed; generate a new plan")}
	}
	root,err:=run(ctx,"info","--format","{{.DockerRootDir}}");if err!=nil||!filepath.IsAbs(root)||strings.ContainsAny(root,"\r\n\x00"){return nil,errors.New("Docker root filesystem unavailable")}
	before,err:=sampleNodeDisk(root,time.Now());if err!=nil{return nil,err}
	removed:=[]string{};removedContainers:=[]string{};failed:=[]string{}
	for _,c:=range append(cmd.Candidates,cmd.PlatformCandidates...){
		// Verify exact tag identity again; Docker refuses removal when a
		// container depends on the image. Never use --force or image ID rm.
		current,e:=run(ctx,"image","inspect","--format","{{.Id}}",c.Tag)
		if e!=nil||current!=c.ImageID{failed=append(failed,c.Tag);continue}
		if _,e=run(ctx,"image","rm",c.Tag);e!=nil{failed=append(failed,c.Tag);continue}
		removed=append(removed,c.Tag)
	}
	for _,c:=range cmd.BuildCandidates{
		if !recheckStorageBuildCandidate(ctx,run,c){failed=append(failed,c.ID);continue}
		// No force, no -v, no prune: Docker refuses to remove running containers.
		if _,e:=run(ctx,"container","rm",c.ID);e!=nil{failed=append(failed,c.ID);continue}
		removedContainers=append(removedContainers,c.ID)
	}
	pruned:=false
	if cmd.PruneBuildCache{
		// Only dangling unused build cache. No --all, system/image/volume
		// prune, no container removal, no deletion of persistent data.
		if _,err=run(ctx,"builder","prune","--force");err==nil{pruned=true}else{failed=append(failed,"build-cache")}
	}
	after,err:=sampleNodeDisk(root,time.Now())
	if err!=nil{return map[string]any{"removedTags":removed,"removedContainers":removedContainers,"failed":failed,"cachePruned":pruned,"diskBefore":before,"diskAfterUnavailable":true},nil}
	return map[string]any{"removedTags":removed,"removedContainers":removedContainers,"failed":failed,"cachePruned":pruned,"diskBefore":before,"diskAfter":after},nil
}

// Older Control Planes validate snapshots with strict schemas. Return the
// previously supported transport fields unless the caller explicitly opts in.
func (s *nodeStorageSnapshot) legacyTransport() {
	for i:=range s.Images {
		s.Images[i].PlatformProof=""
		s.Images[i].PlatformLegacyCandidate=false
	}
	for i:=range s.Containers {
		c:=&s.Containers[i];c.StateStatus="";c.ExitCode=nil;c.MountCount=nil;c.CreatedAt="";c.FinishedAt=""
	}
}
func runNodeStorage(cfg config,w *writer,cmd nodeStorageCommand) {
	if !metricDeploymentIDPattern.MatchString(cmd.RequestID){return}
	send:=func(result any,err error){
		event:=map[string]any{"type":"nodeStorage","requestId":cmd.RequestID,"ok":err==nil}
		if err!=nil{event["error"]=err.Error()}else{event["result"]=result}
		payload,e:=json.Marshal(event)
		if e!=nil||len(payload)>maxStorageOutput{event=map[string]any{"type":"nodeStorage","requestId":cmd.RequestID,"ok":false,"error":"storage result exceeded response limit"}}
		_ = w.send(event)
	}
	if cmd.Action=="hostInventory"{
		if !hostInventoryMu.TryLock(){send(nil,errors.New("host inventory is already running"));return}
		defer hostInventoryMu.Unlock()
		ctx,cancel:=context.WithTimeout(context.Background(),55*time.Second);defer cancel()
		inventory,err:=collectHostInventory(ctx,cfg,storageDocker);send(inventory,err);return
	}
	if cmd.Action=="hostMaintenanceIdle"{
		if !runtimeMu.TryLock(){send(map[string]bool{"idle":false},nil);return}
		defer runtimeMu.Unlock()
		ctx,cancel:=context.WithTimeout(context.Background(),8*time.Second);defer cancel()
		out,err:=hostRun(ctx,"systemctl","list-units","--all","--state=active,activating,deactivating","--no-legend","--no-pager","--plain","rundea-os-update-*.service","rundea-host-reboot-*.timer","rundea-host-reboot-*.service")
		send(map[string]bool{"idle":strings.TrimSpace(out)==""},err);return
	}
	if cmd.Action=="hostBootIdentity" {
		id,err:=currentBootID();send(map[string]string{"bootId":id},err);return
	}
	if cmd.Action=="hostMaintenancePlan"||cmd.Action=="hostMaintenanceApply"{
		if cmd.HostSpec==nil{send(nil,errors.New("host maintenance spec required"));return}
		if !runtimeMu.TryLock(){send(nil,errors.New("node runtime is busy; retry when idle"));return}
		defer runtimeMu.Unlock()
		timeout:=55*time.Second
		if cmd.Action=="hostMaintenanceApply"{timeout=18*time.Minute}
		ctx,cancel:=context.WithTimeout(context.Background(),timeout);defer cancel()
		if cmd.Action=="hostMaintenancePlan"{p,err:=hostMaintenancePlan(ctx,*cmd.HostSpec);send(p,err);return}
		result,err:=applyHostMaintenance(ctx,*cmd.HostSpec,cmd.HostFingerprint);send(result,err);return
	}
	if cmd.Action!="inspect"&&cmd.Action!="apply"{send(nil,errors.New("unsupported storage action"));return}
	if !runtimeMu.TryLock(){send(nil,errors.New("node runtime is busy; retry when idle"));return}
	defer runtimeMu.Unlock()
	ctx,cancel:=context.WithTimeout(context.Background(),75*time.Second);defer cancel()
	if cmd.Action=="inspect" {
		s,err:=storageSnapshot(ctx,cfg,storageDocker)
		if err==nil&&cmd.VerifyLegacyPlatformImages&&s.CleanupInventoryComplete&&s.ExtendedCleanupSupported{
			probe,cancel:=context.WithTimeout(ctx,25*time.Second)
			verifyLegacyPlatformMetadata(probe,storageDocker,s.Images,nil)
			cancel()
			s.boundDetails()
		}
		if err==nil&&cmd.InventoryVersion<2&&!cmd.VerifyLegacyPlatformImages{s.legacyTransport()}
		send(s,err);return
	}
	s,err:=applyNodeStorage(ctx,cfg,cmd,storageDocker);send(s,err)
}
