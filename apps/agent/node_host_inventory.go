package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const maxHostMounts = 32
const maxHostEntries = 750000
const maxHostDepth = 128
const maxHostImages = 1024

var hostInventoryMu sync.Mutex

type hostMount struct {
	Path string
	FSType string
}
type hostStorageBucket struct {
	Category string `json:"category"`
	AllocatedBytes uint64 `json:"allocatedBytes"`
}
type hostFilesystem struct {
	Mount string `json:"mount"`
	FSType string `json:"fsType"`
	TotalBytes uint64 `json:"totalBytes"`
	UsedBytes uint64 `json:"usedBytes"`
	AvailableBytes uint64 `json:"availableBytes"`
	ReservedBytes uint64 `json:"reservedBytes"`
	ScannedBytes uint64 `json:"scannedBytes"`
	UnattributedBytes uint64 `json:"unattributedBytes"`
	OverlappingBytes uint64 `json:"overlappingBytes"`
	Entries int `json:"entries"`
	Complete bool `json:"complete"`
	Buckets []hostStorageBucket `json:"buckets"`
}
type hostImageRecord struct {
	Tag string `json:"tag"`
	ImageID string `json:"imageId"`
	Size string `json:"size"`
	TopLevel bool `json:"topLevel"`
}
type hostImageInventory struct {
	TopLevelUnique int `json:"topLevelUnique"`
	AllUnique int `json:"allUnique"`
	HiddenUnique int `json:"hiddenUnique"`
	Images []hostImageRecord `json:"images"`
}
type hostProcess struct {
	PID int `json:"pid"`
	Name string `json:"name"`
	RSSBytes uint64 `json:"rssBytes"`
}
type hostUnit struct {
	Name string `json:"name"`
	Active string `json:"active"`
	Sub string `json:"sub"`
}
type hostListener struct {
	Protocol string `json:"protocol"`
	Family string `json:"family"`
	Port int `json:"port"`
	Scope string `json:"scope"`
}
type nodeHostInventory struct {
	At string `json:"at"`
	CPUCount int `json:"cpuCount"`
	MemoryTotalBytes uint64 `json:"memoryTotalBytes"`
	MemoryAvailableBytes uint64 `json:"memoryAvailableBytes"`
	Filesystems []hostFilesystem `json:"filesystems"`
	SkippedMounts int `json:"skippedMounts"`
	ImageInventory *hostImageInventory `json:"imageInventory,omitempty"`
	Processes []hostProcess `json:"processes"`
	Services []hostUnit `json:"services"`
	Listeners []hostListener `json:"listeners"`
	Warnings []string `json:"warnings"`
}

// Only metadata is read. No request-supplied paths, file contents, environment,
// command lines, raw systemctl output, or arbitrary commands leave the host.
func hostReadBounded(path string, limit int64) ([]byte,error) {
	f,err:=os.Open(path); if err!=nil{return nil,err}
	defer f.Close()
	b,err:=io.ReadAll(io.LimitReader(f,limit+1))
	if err!=nil || int64(len(b))>limit{return nil,errors.New("host metadata unavailable or exceeded bounds")}
	return b,nil
}

func hostMountInfo(input string) ([]hostMount,error) {
	var mounts []hostMount
	unescape:=strings.NewReplacer(`\040`," ",`\011`,"\t",`\012`,"\n",`\134`,`\`)
	for _,line:=range strings.Split(strings.TrimSpace(input),"\n") {
		f:=strings.Fields(line)
		if len(f)<10{return nil,errors.New("incomplete mount inventory")}
		sep:=0
		for i:=6;i<len(f);i++{if f[i]=="-"{sep=i;break}}
		if sep==0||sep+3>=len(f){return nil,errors.New("invalid mount inventory")}
		p:=unescape.Replace(f[4])
		if !filepath.IsAbs(p)||filepath.Clean(p)!=p{return nil,errors.New("invalid mount point")}
		mounts=append(mounts,hostMount{Path:p,FSType:f[sep+1]})
	}
	if len(mounts)==0||len(mounts)>8192{return nil,errors.New("mount inventory exceeded bounds")}
	return mounts,nil
}
var localHostFS=map[string]bool{"ext2":true,"ext3":true,"ext4":true,"xfs":true,"btrfs":true,"zfs":true,"f2fs":true,"vfat":true,"exfat":true,"ntfs3":true,"jfs":true,"reiserfs":true,"bcachefs":true}
func hostPathUnder(path,base string) bool { return base!=""&&(path==base||strings.HasPrefix(path,base+string(os.PathSeparator))) }
func hostCanonicalPath(path string) string {
	if !filepath.IsAbs(path){return ""}
	real,err:=filepath.EvalSymlinks(filepath.Clean(path))
	if err!=nil||real=="/"||!filepath.IsAbs(real){return ""}
	return real
}
func hostCategory(path,docker,agent string) string {
	if hostPathUnder(path,docker) {
		rel,_:=filepath.Rel(docker,path)
		first:=strings.Split(rel,string(os.PathSeparator))[0]
		switch first {
		case "containers":
			if strings.HasSuffix(path,"-json.log")||strings.Contains(filepath.Base(path),"-json.log."){return "docker-container-logs"}
			return "docker-container-metadata"
		case "overlay2","overlay","aufs","btrfs","zfs","vfs","devicemapper": return "docker-layers"
		case "volumes": return "docker-volumes"
		case "buildkit","builder": return "docker-build-cache"
		case "image": return "docker-image-metadata"
		case "containerd": return "docker-containerd"
		default:return "docker-other"
		}
	}
	if hostPathUnder(path,"/var/lib/containerd"){return "containerd"}
	if hostPathUnder(path,"/var/lib/rundea-platform-updater/backups"){return "platform-checkpoints"}
	if hostPathUnder(path,"/var/lib/rundea-platform-updater"){return "platform-updater"}
	if hostPathUnder(path,agent){
		if hostPathUnder(path,filepath.Join(agent,"deployments")){return "agent-deployments"}
		return "agent-state"
	}
	if hostPathUnder(path,"/var/log/journal"){return "journal"}
	if hostPathUnder(path,"/var/log"){return "system-logs"}
	if hostPathUnder(path,"/var/cache"){return "system-cache"}
	if hostPathUnder(path,"/var/tmp"){return "temporary"}
	if hostPathUnder(path,"/var/lib"){return "other-var-lib"}
	if hostPathUnder(path,"/var"){return "other-var"}
	if hostPathUnder(path,"/usr")||hostPathUnder(path,"/lib")||hostPathUnder(path,"/bin")||hostPathUnder(path,"/sbin"){return "os-packages"}
	if hostPathUnder(path,"/home")||hostPathUnder(path,"/root"){return "home-data"}
	if hostPathUnder(path,"/opt")||hostPathUnder(path,"/srv"){return "other-applications"}
	if hostPathUnder(path,"/tmp")||hostPathUnder(path,"/var/tmp"){return "temporary"}
	if hostPathUnder(path,"/boot"){return "boot"}
	if path=="/swapfile"||path=="/swap.img"{return "swap-file"}
	return "other"
}

type hostInode struct { dev uint64; ino uint64 }
type hostScan struct {
	ctx context.Context
	mountPoints map[string]bool
	remaining int
	docker string
	agent string
}
// Streaming, bounded directory traversal. Do not follow symlinks or descend
// into any other mount (including bind mounts on the same device).
// Stat_t.Blocks accounts allocated bytes; hard links count once per filesystem.
// Reflinks, compression, snapshots, deleted-but-open files and FS metadata
// can differ from these estimates, so report the reconciliation explicitly.
func (s *hostScan) scan(root string,dev uint64,fs *hostFilesystem) {
	buckets:=map[string]uint64{}
	seen:=map[hostInode]bool{}
	fs.Complete=true
	var walk func(string,int)
	walk=func(path string,depth int){
		if s.ctx.Err()!=nil||s.remaining<=0||depth>maxHostDepth{fs.Complete=false;return}
		if path!=root&&s.mountPoints[path]{return}
		info,err:=os.Lstat(path)
		if err!=nil{fs.Complete=false;return}
		st,ok:=info.Sys().(*syscall.Stat_t)
		if !ok{fs.Complete=false;return}
		if uint64(st.Dev)!=dev{return}
		s.remaining--;fs.Entries++
		if st.Blocks<0||uint64(st.Blocks)>maxSafeMetricCounter/512{fs.Complete=false;return}
		if !info.IsDir()&&st.Nlink>1 {
			key:=hostInode{uint64(st.Dev),uint64(st.Ino)}
			if seen[key]{return}
			seen[key]=true
		}
		allocated:=uint64(st.Blocks)*512
		if fs.ScannedBytes>maxSafeMetricCounter-allocated{fs.Complete=false;return}
		fs.ScannedBytes+=allocated
		buckets[hostCategory(path,s.docker,s.agent)]+=allocated
		if !info.IsDir(){return}
		// O_NOFOLLOW ensures a replaced directory cannot redirect the scan.
		fd,err:=syscall.Open(path,syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC,0)
		if err!=nil{fs.Complete=false;return}
		file:=os.NewFile(uintptr(fd),path)
		defer file.Close()
		fresh,err:=file.Stat()
		if err!=nil||!os.SameFile(info,fresh){fs.Complete=false;return}
		for {
			if s.ctx.Err()!=nil||s.remaining<=0{fs.Complete=false;return}
			entries,e:=file.ReadDir(128)
			for _,entry:=range entries{
				if s.ctx.Err()!=nil||s.remaining<=0{fs.Complete=false;return}
				walk(filepath.Join(path,entry.Name()),depth+1)
			}
			if e==io.EOF{return}
			if e!=nil{fs.Complete=false;return}
		}
	}
	walk(root,0)
	fs.Buckets=[]hostStorageBucket{}
	for category,size:=range buckets{fs.Buckets=append(fs.Buckets,hostStorageBucket{category,size})}
	sort.Slice(fs.Buckets,func(i,j int)bool{if fs.Buckets[i].AllocatedBytes==fs.Buckets[j].AllocatedBytes{return fs.Buckets[i].Category<fs.Buckets[j].Category};return fs.Buckets[i].AllocatedBytes>fs.Buckets[j].AllocatedBytes})
	if fs.UsedBytes>=fs.ScannedBytes{fs.UnattributedBytes=fs.UsedBytes-fs.ScannedBytes}else{fs.OverlappingBytes=fs.ScannedBytes-fs.UsedBytes}
}
func hostFilesystemStats(m hostMount) (hostFilesystem,uint64,error) {
	f:=hostFilesystem{Mount:m.Path,FSType:m.FSType,Buckets:[]hostStorageBucket{}}
	info,err:=os.Lstat(m.Path)
	if err!=nil||!info.IsDir(){return f,0,errors.New("mount unavailable")}
	st,ok:=info.Sys().(*syscall.Stat_t)
	if !ok{return f,0,errors.New("mount device unavailable")}
	var stat syscall.Statfs_t
	if err:=syscall.Statfs(m.Path,&stat);err!=nil{return f,0,err}
	if stat.Bsize<=0{return f,0,errors.New("invalid filesystem block size")}
	block:=uint64(stat.Bsize)
	if stat.Blocks>maxSafeMetricCounter/block||stat.Bfree>stat.Blocks||stat.Bavail>stat.Bfree{return f,0,errors.New("invalid filesystem counters")}
	f.TotalBytes=stat.Blocks*block
	f.AvailableBytes=stat.Bavail*block
	f.ReservedBytes=(stat.Bfree-stat.Bavail)*block
	f.UsedBytes=(stat.Blocks-stat.Bfree)*block
	return f,uint64(st.Dev),nil
}

func hostAllImages(ctx context.Context, run storageRunner) (*hostImageInventory,error) {
	list:=func(all bool)([]hostImageRecord,error){
		args:=[]string{"image","ls"}
		if all{args=append(args,"--all")}
		args=append(args,"--no-trunc","--format","{{.ID}}|{{.Repository}}|{{.Tag}}|{{.Size}}")
		v,err:=run(ctx,args...);if err!=nil{return nil,err}
		lines,err:=storageLines(v);if err!=nil||len(lines)>maxHostImages{return nil,errors.New("image inventory exceeded bounds")}
		result:=[]hostImageRecord{}
		for _,line:=range lines{
			f:=strings.Split(line,"|")
			if len(f)!=4||!storageImageID.MatchString(f[0])||len(f[1])+len(f[2])>256||len(f[3])>40{return nil,errors.New("invalid image inventory")}
			result=append(result,hostImageRecord{Tag:f[1]+":"+f[2],ImageID:f[0],Size:f[3]})
		}
		return result,nil
	}
	top,err:=list(false);if err!=nil{return nil,err}
	all,err:=list(true);if err!=nil{return nil,err}
	topIDs:=map[string]bool{};allIDs:=map[string]bool{}
	for _,im:=range top{topIDs[im.ImageID]=true}
	hidden:=0
	for i:=range all{
		im:=&all[i];im.TopLevel=topIDs[im.ImageID]
		if !allIDs[im.ImageID]&&!im.TopLevel{hidden++}
		allIDs[im.ImageID]=true
	}
	for id:=range topIDs{if !allIDs[id]{return nil,errors.New("image inventory changed during collection")}}
	return &hostImageInventory{TopLevelUnique:len(topIDs),AllUnique:len(allIDs),HiddenUnique:hidden,Images:all},nil
}
var hostSafeName=regexp.MustCompile(`^[A-Za-z0-9_.@:+-]{1,128}$`)
func hostTopProcesses(ctx context.Context)([]hostProcess,error){
	entries,err:=os.ReadDir("/proc");if err!=nil{return nil,err}
	result:=[]hostProcess{};n:=0
	for _,entry:=range entries{
		if ctx.Err()!=nil{return nil,ctx.Err()}
		pid,e:=strconv.Atoi(entry.Name());if e!=nil||pid<=0{continue}
		n++;if n>8192{return nil,errors.New("process inventory exceeded bounds")}
		b,e:=hostReadBounded(filepath.Join("/proc",entry.Name(),"status"),32*1024);if e!=nil{continue}
		name:="";rss:=uint64(0)
		for _,line:=range strings.Split(string(b),"\n"){
			if strings.HasPrefix(line,"Name:"){name=strings.TrimSpace(strings.TrimPrefix(line,"Name:"))}
			f:=strings.Fields(line)
			if len(f)==3&&f[0]=="VmRSS:"&&f[2]=="kB"{v,e:=strconv.ParseUint(f[1],10,64);if e==nil&&v<=maxSafeMetricCounter/1024{rss=v*1024}}
		}
		if !hostSafeName.MatchString(name){name="other-process"}
		result=append(result,hostProcess{pid,name,rss})
	}
	sort.Slice(result,func(i,j int)bool{if result[i].RSSBytes==result[j].RSSBytes{return result[i].PID<result[j].PID};return result[i].RSSBytes>result[j].RSSBytes})
	if len(result)>25{result=result[:25]}
	return result,nil
}
func hostSystemUnits(ctx context.Context)([]hostUnit,error){
	ctx,cancel:=context.WithTimeout(ctx,5*time.Second);defer cancel()
	cmd:=exec.CommandContext(ctx,"systemctl","list-units","--type=service","--all","--no-legend","--no-pager","--plain")
	var output limitedStorageBuffer;cmd.Stdout=&output
	if cmd.Run()!=nil{return nil,errors.New("systemd inventory unavailable")}
	result:=[]hostUnit{}
	for _,line:=range strings.Split(strings.TrimSpace(output.String()),"\n"){
		f:=strings.Fields(line);if len(f)<4||!strings.HasSuffix(f[0],".service")||!hostSafeName.MatchString(f[0])||!hostSafeName.MatchString(f[2])||!hostSafeName.MatchString(f[3]){continue}
		result=append(result,hostUnit{f[0],f[2],f[3]})
		if len(result)>512{return nil,errors.New("systemd inventory exceeded bounds")}
	}
	return result,nil
}
func hostListeners(ctx context.Context)([]hostListener,error){
	result:=[]hostListener{};seen:=map[string]bool{}
	for _,p:=range []struct{name,protocol,family string}{{"tcp","tcp","ipv4"},{"tcp6","tcp","ipv6"},{"udp","udp","ipv4"},{"udp6","udp","ipv6"}}{
		if ctx.Err()!=nil{return nil,ctx.Err()}
		data,err:=hostReadBounded("/proc/net/"+p.name,512*1024)
		if err!=nil{if os.IsNotExist(err){continue};return nil,err}
		scanner:=bufio.NewScanner(strings.NewReader(string(data)))
		for scanner.Scan(){
			f:=strings.Fields(scanner.Text());if len(f)<4{continue}
			if (p.protocol=="tcp"&&f[3]!="0A")||(p.protocol=="udp"&&f[3]!="07"){continue}
			addr,portHex,ok:=strings.Cut(f[1],":");if !ok{continue}
			port,err:=strconv.ParseUint(portHex,16,16);if err!=nil||port==0{continue}
			scope:="specific";if strings.Trim(addr,"0")==""{scope="any"}
			key:=fmt.Sprintf("%s/%s/%d/%s",p.protocol,p.family,port,scope);if seen[key]{continue};seen[key]=true
			result=append(result,hostListener{p.protocol,p.family,int(port),scope})
			if len(result)>512{return nil,errors.New("listener inventory exceeded bounds")}
		}
		if scanner.Err()!=nil{return nil,scanner.Err()}
	}
	sort.Slice(result,func(i,j int)bool{if result[i].Port==result[j].Port{return result[i].Protocol+result[i].Family+result[i].Scope<result[j].Protocol+result[j].Family+result[j].Scope};return result[i].Port<result[j].Port})
	return result,nil
}

func collectHostInventory(ctx context.Context,cfg config,run storageRunner)(nodeHostInventory,error){
	s:=nodeHostInventory{At:time.Now().UTC().Format(time.RFC3339Nano),CPUCount:runtime.NumCPU(),Filesystems:[]hostFilesystem{},Processes:[]hostProcess{},Services:[]hostUnit{},Listeners:[]hostListener{},Warnings:[]string{}}
	warn:=func(v string){s.Warnings=append(s.Warnings,v)}
	var err error
	s.MemoryTotalBytes,err=nodeTotalMemoryBytes();if err!=nil{warn("total memory unavailable")}
	s.MemoryAvailableBytes,err=storageMemoryAvailable();if err!=nil{warn("available memory unavailable")}
	// Collect quick metadata first, so a bounded filesystem scan cannot hide it.
	docker:=""
	quick,cancel:=context.WithTimeout(ctx,12*time.Second)
	if root,e:=run(quick,"info","--format","{{.DockerRootDir}}");e==nil{docker=hostCanonicalPath(root)}
	if docker==""{warn("Docker root path unavailable; host categories may be incomplete")}
	if images,e:=hostAllImages(quick,run);e==nil{s.ImageInventory=images}else{warn("complete Docker image inventory unavailable")}
	if ps,e:=hostTopProcesses(quick);e==nil{s.Processes=ps}else{warn("process metadata unavailable")}
	if units,e:=hostSystemUnits(quick);e==nil{s.Services=units}else{warn("systemd service metadata unavailable")}
	if listeners,e:=hostListeners(quick);e==nil{s.Listeners=listeners}else{warn("listener metadata unavailable")}
	cancel()
	b,err:=hostReadBounded("/proc/self/mountinfo",4*1024*1024);if err!=nil{return s,errors.New("mount inventory unavailable")}
	mounts,err:=hostMountInfo(string(b));if err!=nil{return s,err}
	points:=map[string]bool{};for _,m:=range mounts{points[m.Path]=true}
	// Root first, then other local persistent filesystems. Bind aliases on the
	// same device are not scanned twice; pseudo and remote mounts are excluded.
	sort.SliceStable(mounts,func(i,j int)bool{return len(mounts[i].Path)<len(mounts[j].Path)})
	seenDevices:=map[uint64]bool{}
	devs:=[]uint64{}
	for _,m:=range mounts{
		if m.Path!="/"&&!localHostFS[m.FSType]{s.SkippedMounts++;continue}
		if len(s.Filesystems)>=maxHostMounts||len(m.Path)>240||strings.ContainsAny(m.Path,"\r\n\t\x00")||len(m.FSType)>40{s.SkippedMounts++;continue}
		f,dev,e:=hostFilesystemStats(m)
		if e!=nil||seenDevices[dev]{s.SkippedMounts++;continue}
		seenDevices[dev]=true;s.Filesystems=append(s.Filesystems,f);devs=append(devs,dev)
	}
	if len(s.Filesystems)==0{return s,errors.New("no local filesystem statistics available")}
	// No runtime mutation lock is acquired by this read-only, bounded scan.
	scan:=&hostScan{ctx:ctx,mountPoints:points,remaining:maxHostEntries,docker:docker,agent:hostCanonicalPath(cfg.WorkDir)}
	for i:=range s.Filesystems{scan.scan(s.Filesystems[i].Mount,devs[i],&s.Filesystems[i]);if !s.Filesystems[i].Complete{warn("filesystem scan incomplete; unaccounted bytes are not cleanup candidates")}}
	// Keep the response bounded without hiding disk totals or the scan status.
	payload,e:=json.Marshal(s)
	if e!=nil||len(payload)>400*1024{s.ImageInventory=nil;warn("detailed image inventory omitted due to response limit")}
	return s,nil
}
