package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
)

const updaterRoot="/usr/local/lib/rundea-platform-updater"
const updaterState="/var/lib/rundea-platform-updater"
const maxUpdaterScript=128*1024
var hostUnitPattern=regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,100}\\.service$")
var hostPackagePattern=regexp.MustCompile("^[a-z0-9][a-z0-9+.-]{0,110}(:[a-z0-9-]{1,20})?$")
var hostVersionPattern=regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9.+:~_-]{0,180}$")
var hostSHA256=regexp.MustCompile("^[0-9a-f]{64}$")
var hostBootID=regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
type hostMaintenanceSpec struct { Kind string `json:"kind"`; Unit string `json:"unit,omitempty"`; Days int `json:"days,omitempty"` }
type hostPackage struct { Name string `json:"name"`; Version string `json:"version"` }
type hostMaintenancePreview struct {
	Kind string `json:"kind"`
	Fingerprint string `json:"fingerprint"`
	Summary string `json:"summary"`
	Packages []hostPackage `json:"packages"`
	BootID string `json:"bootId,omitempty"`
	RunningContainers int `json:"runningContainers"`
	RequiresDrained bool `json:"requiresDrained"`
}
type hostMaintenanceOutcome struct { Status string `json:"status"`; BootID string `json:"bootId,omitempty"` }

func hostAllowedUnit(unit string) bool {
	if !hostUnitPattern.MatchString(unit) || strings.Contains(unit,"@") {return false}
	lower:=strings.ToLower(unit)
	for _,prefix:=range []string{"rundea","docker","containerd","podman","ssh","sshd","systemd","dbus","network","firewall","ufw","nft","postgres","mysql","mariadb","redis","caddy","nginx","haproxy","kube","polkit","snapd","apt","unattended"} {
		if strings.HasPrefix(lower,prefix){return false}
	}
	// A root-owned Agent environment explicitly opts individual external
	// services in. No control-plane request may expand this local ACL.
	for _,allowed:=range strings.Split(os.Getenv("RUNDEA_HOST_MANAGED_UNITS"),","){
		if strings.TrimSpace(allowed)==unit{return true}
	}
	return false
}
func hostRun(ctx context.Context,program string,args ...string)(string,error){
	cmd:=exec.CommandContext(ctx,program,args...)
	cmd.Env=append(os.Environ(),"LC_ALL=C","DEBIAN_FRONTEND=noninteractive")
	var output limitedStorageBuffer;cmd.Stdout=&output
	if err:=cmd.Run();err!=nil{return "",errors.New("host operation failed or exceeded its bound")}
	return strings.TrimSpace(output.String()),nil
}
func rootOwned(path string,dir bool) error {
	info,err:=os.Lstat(path);if err!=nil{return err}
	stat,ok:=info.Sys().(*syscall.Stat_t)
	if !ok||stat.Uid!=0||info.Mode()&0022!=0||((!dir&&!info.Mode().IsRegular())||(dir&&!info.IsDir())){
		return errors.New("host maintenance path must be root-owned and not writable by other users")
	};return nil
}
func hostRunningContainers(ctx context.Context)(int,error){
	out,err:=storageDocker(ctx,"ps","-q","--no-trunc");if err!=nil{return 0,err}
	rows,err:=storageLines(out);if err!=nil{return 0,err};return len(rows),nil
}
func currentBootID()(string,error){
	raw,err:=os.ReadFile("/proc/sys/kernel/random/boot_id")
	id:=strings.TrimSpace(string(raw));if err!=nil||!hostBootID.MatchString(id){return "",errors.New("host boot identity unavailable")}
	return id,nil
}
func parseHostAptPlan(output string)([]hostPackage,error){
	result:=[]hostPackage{};seen:=map[string]bool{}
	for _,line:=range strings.Split(output,"\n"){
		if strings.HasPrefix(line,"Remv ")||strings.HasPrefix(line,"Purg "){return nil,errors.New("package removals are not permitted")}
		if !strings.HasPrefix(line,"Inst "){continue}
		f:=strings.Fields(line)
		// A known installed version in square brackets is mandatory. Never
		// introduce new packages, remove packages, or infer a missing version.
		if len(f)<4||!strings.HasPrefix(f[2],"[")||!strings.HasSuffix(f[2],"]")||!strings.HasPrefix(f[3],"("){return nil,errors.New("new or unrecognized package operation")}
		pkg,version:=f[1],strings.TrimSuffix(strings.TrimPrefix(f[3],"("),")")
		if !hostPackagePattern.MatchString(pkg)||!hostVersionPattern.MatchString(version)||seen[pkg]{return nil,errors.New("invalid or duplicate package identity")}
		seen[pkg]=true;result=append(result,hostPackage{Name:pkg,Version:version})
		if len(result)>128{return nil,errors.New("too many package updates for one bounded operation")}
	}
	sort.Slice(result,func(i,j int)bool{return result[i].Name<result[j].Name})
	return result,nil
}
func hostAptSupported() bool {
	_,err:=exec.LookPath("apt-get");return err==nil
}
func hostAptArguments(packages []hostPackage) []string{
	args:=[]string{"--no-remove","--only-upgrade","--no-install-recommends","-o","Dpkg::Options::=--force-confold","-o","DPkg::Lock::Timeout=30","install"}
	for _,p:=range packages{args=append(args,p.Name+"="+p.Version)}
	return args
}
func hostHash(values ...any) string {raw,_:=json.Marshal(values);return fmt.Sprintf("%x",sha256.Sum256(raw))}
func hostServiceState(ctx context.Context,unit string)(string,error){
	if !hostAllowedUnit(unit){return "",errors.New("service is protected or not explicitly allowed by the host owner")}
	out,err:=hostRun(ctx,"systemctl","show","--property=Id,LoadState,ActiveState,SubState,FragmentPath",unit)
	if err!=nil||!strings.Contains(out,"Id="+unit+"\n")&&!strings.HasSuffix(out,"Id="+unit)||!strings.Contains(out,"LoadState=loaded") {return "",errors.New("exact service unit is not loaded")}
	for _,line:=range strings.Split(out,"\n"){
		if strings.HasPrefix(line,"FragmentPath="){path:=strings.TrimPrefix(line,"FragmentPath=");if path==""||rootOwned(path,false)!=nil{return "",errors.New("service file is not a secure root-owned unit")}}
	}
	return out,nil
}
func updaterImage(ctx context.Context)(string,error){
	out,err:=storageDocker(ctx,"ps","--filter","label=com.docker.compose.service=api","--format","{{.ID}}")
	if err!=nil{return "",err}
	rows,err:=storageLines(out);if err!=nil{return "",err}
	found:=""
	for _,row:=range rows{
		if !regexp.MustCompile("^[0-9a-f]{12,64}$").MatchString(row){return "",errors.New("invalid container identity")}
		v,err:=storageDocker(ctx,"inspect","--format","{{.Config.Image}}|{{.Image}}|{{.State.Health.Status}}",row)
		if err!=nil{continue}
		p:=strings.Split(v,"|")
		if len(p)!=3||!strings.HasPrefix(p[0],"ghcr.io/annetbg-wq/rundea-api:")||!platformStorageTag.MatchString(p[0])||p[2]!="healthy"||!storageImageID.MatchString(p[1]){continue}
		// Exact registry config digest, not merely the mutable local tag.
		probe,cancel:=context.WithTimeout(ctx,12*time.Second)
		manifest,err:=storageDocker(probe,"manifest","inspect","--verbose",p[0]);cancel()
		if err!=nil||!platformManifestMatches(manifest,p[0],p[1]){continue}
		if found!=""{return "",errors.New("ambiguous platform API image")};found=p[1]
	}
	if found==""{return "",errors.New("no healthy canonical API image with verified registry digest")}
	return found,nil
}
func updaterArchiveFile(data []byte,expected string)([]byte,error){
	if len(data)>maxStorageOutput{return nil,errors.New("updater archive too large")}
	reader:=tar.NewReader(bytes.NewReader(data));h,err:=reader.Next()
	if err!=nil||h.Typeflag!=tar.TypeReg||filepath.Base(h.Name)!=expected||h.Name!=expected||h.Size<=0||h.Size>maxUpdaterScript{return nil,errors.New("invalid updater bundle entry")}
	value,err:=io.ReadAll(io.LimitReader(reader,maxUpdaterScript+1));if err!=nil||int64(len(value))!=h.Size{return nil,errors.New("invalid updater bundle length")}
	if _,err=reader.Next();err!=io.EOF{return nil,errors.New("updater bundle contains unexpected entries")}
	return value,nil
}
func updaterFiles(ctx context.Context)(map[string][]byte,error){
	if os.Geteuid()!=0||rootOwned(updaterRoot,true)!=nil||rootOwned(updaterState,true)!=nil{return nil,errors.New("installed root-owned platform worker is required")}
	for _,name:=range []string{"platform_updater.py","RUN_PLATFORM_UPDATER.sh"}{if rootOwned(filepath.Join(updaterRoot,name),false)!=nil{return nil,errors.New("installed platform worker files are not secure")}}
	image,err:=updaterImage(ctx);if err!=nil{return nil,err}
	id,err:=storageDocker(ctx,"create","--network","none","--read-only","--entrypoint","/bin/false",image)
	if err!=nil||!regexp.MustCompile("^[0-9a-f]{64}$").MatchString(id){return nil,errors.New("could not isolate verified platform image")}
	defer func(){c,cancel:=context.WithTimeout(context.Background(),10*time.Second);defer cancel();_,_=storageDocker(c,"container","rm",id)}()
	result:=map[string][]byte{}
	for _,name:=range []string{"platform_updater.py","RUN_PLATFORM_UPDATER.sh"}{
		cmd:=exec.CommandContext(ctx,"docker","cp",id+":/app/infra/live/"+name,"-");var buffer limitedStorageBuffer;cmd.Stdout=&buffer
		if cmd.Run()!=nil{return nil,errors.New("could not read immutable updater bundle")}
		value,err:=updaterArchiveFile([]byte(buffer.String()),name);if err!=nil{return nil,err};result[name]=value
	}
	if !bytes.Contains(result["RUN_PLATFORM_UPDATER.sh"],[]byte(".pending-worker"))||!bytes.Contains(result["platform_updater.py"],[]byte("sync_verified_worker")){return nil,errors.New("verified API release does not include self-updating worker bundle")}
	return result,nil
}
func updaterDigest(files map[string][]byte)string{return hostHash(files["platform_updater.py"],files["RUN_PLATFORM_UPDATER.sh"])}
func atomicHostFile(path string,data []byte,mode os.FileMode)error{
	tmp,err:=os.CreateTemp(filepath.Dir(path),".rundea-host-");if err!=nil{return err};defer os.Remove(tmp.Name())
	defer tmp.Close();if err=tmp.Chmod(mode);err!=nil{return err};if _,err=tmp.Write(data);err!=nil{return err}
	if err=tmp.Sync();err!=nil{return err};if err=tmp.Close();err!=nil{return err}
	return os.Rename(tmp.Name(),path)
}
func installUpdaterFiles(ctx context.Context,expected string) error{
	if os.Geteuid()!=0||rootOwned(updaterRoot,true)!=nil||rootOwned(updaterState,true)!=nil{return errors.New("secure installed updater required")}
	lockPath:=filepath.Join(updaterState,"worker.lock")
	fd,err:=syscall.Open(lockPath,syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW,0600);if err!=nil{return errors.New("updater lock unavailable")}
	lock:=os.NewFile(uintptr(fd),"worker lock");defer lock.Close()
	if rootOwned(lockPath,false)!=nil||syscall.Flock(fd,syscall.LOCK_EX|syscall.LOCK_NB)!=nil{return errors.New("platform updater is busy or lock is insecure")}
	defer syscall.Flock(fd,syscall.LOCK_UN)
	files,err:=updaterFiles(ctx);if err!=nil{return err}
	if updaterDigest(files)!=expected{return errors.New("verified updater bundle changed; preview again")}
	py:=files["platform_updater.py"];shell:=files["RUN_PLATFORM_UPDATER.sh"]
	for _,check:=range []struct{program string;args []string;body []byte}{
		{"python3",[]string{"-c","import sys; compile(sys.stdin.buffer.read(), 'platform_updater.py', 'exec')"},py},
		{"/bin/bash",[]string{"-n"},shell},
	}{
		cmd:=exec.CommandContext(ctx,check.program,check.args...);cmd.Stdin=bytes.NewReader(check.body)
		if cmd.Run()!=nil{return errors.New("verified updater bundle syntax check failed")}
	}
	path:=filepath.Join(updaterRoot,"platform_updater.py");wrap:=filepath.Join(updaterRoot,"RUN_PLATFORM_UPDATER.sh")
	old,err:=os.ReadFile(path);if err!=nil||len(old)>maxUpdaterScript{return errors.New("could not preserve previous updater")}
	// Wrapper first; it supports rollback of a pending worker at next timer tick.
	if err=atomicHostFile(wrap,shell,0700);err!=nil{return err}
	if bytes.Equal(old,py){return nil}
	if _,err=os.Lstat(filepath.Join(updaterRoot,".pending-worker"));err==nil{return errors.New("previous worker upgrade is awaiting verification")}else if !os.IsNotExist(err){return err}
	if err=atomicHostFile(path+".previous",old,0600);err!=nil{return err}
	marker:=[]byte(fmt.Sprintf("%x\n",sha256.Sum256(py)))
	if err=atomicHostFile(filepath.Join(updaterRoot,".pending-worker"),marker,0600);err!=nil{return err}
	return atomicHostFile(path,py,0600)
}
func hostMaintenancePlan(ctx context.Context,spec hostMaintenanceSpec)(hostMaintenancePreview,error){
	p:=hostMaintenancePreview{Kind:spec.Kind,Packages:[]hostPackage{}}
	var evidence any
	switch spec.Kind{
	case "START_SERVICE","STOP_SERVICE","RESTART_SERVICE":
		if spec.Days!=0{return p,errors.New("unexpected retention input")}
		state,err:=hostServiceState(ctx,spec.Unit);if err!=nil{return p,err};evidence=state;p.Summary=spec.Kind+" "+spec.Unit+" (locally authorized unit)"
	case "VACUUM_JOURNAL":
		if spec.Unit!=""||(spec.Days!=14&&spec.Days!=30){return p,errors.New("journal retention must be 14 or 30 days")}
		if _,err:=hostRun(ctx,"journalctl","--disk-usage");err!=nil{return p,err};p.Summary=fmt.Sprintf("Remove archived journal logs older than %d days",spec.Days);evidence=spec.Days
	case "CLEAN_APT_CACHE","REFRESH_APT_INDEX":
		if spec.Unit!=""||spec.Days!=0||!hostAptSupported(){return p,errors.New("APT maintenance requires Debian/Ubuntu apt-get")}
		p.Summary=spec.Kind+" (package cache only, no installed package removals)";evidence=spec.Kind
	case "UPDATE_OS","REBOOT":
		if spec.Unit!=""||spec.Days!=0{return p,errors.New("unexpected host action fields")}
		n,err:=hostRunningContainers(ctx);if err!=nil{return p,err};p.RunningContainers=n;p.RequiresDrained=true
		if n!=0{return p,errors.New("drain all running containers before OS updates or reboot")}
		if spec.Kind=="UPDATE_OS" {
			if !hostAptSupported(){return p,errors.New("OS updates supported only on apt-get hosts")}
			out,err:=hostRun(ctx,"apt-get","-s","--no-remove","upgrade");if err!=nil{return p,err}
			p.Packages,err=parseHostAptPlan(out);if err!=nil{return p,err}
			if len(p.Packages)==0{return p,errors.New("no eligible package updates in local APT index")}
			p.Summary="Upgrade exact installed package versions; no additions or removals";evidence=p.Packages
		}else{
			p.BootID,err=currentBootID();if err!=nil{return p,err};p.Summary="Reboot the drained server; verify a new boot identity after reconnect";evidence=p.BootID
		}
	case "SYNC_PLATFORM_UPDATER":
		if spec.Unit!=""||spec.Days!=0{return p,errors.New("unexpected updater fields")}
		files,err:=updaterFiles(ctx);if err!=nil{return p,err}
		p.Fingerprint=updaterDigest(files);p.Summary="Install updater scripts from exact healthy registry-verified API image, with previous worker preserved";return p,nil
	default:return p,errors.New("unsupported host maintenance action")
	}
	p.Fingerprint=hostHash(spec,evidence);return p,nil
}
func applyHostMaintenance(ctx context.Context,spec hostMaintenanceSpec,fingerprint string)(hostMaintenanceOutcome,error){
	result:=hostMaintenanceOutcome{Status:"SUCCEEDED"}
	if !hostSHA256.MatchString(fingerprint){return result,errors.New("invalid host maintenance fingerprint")}
	preview,err:=hostMaintenancePlan(ctx,spec);if err!=nil{return result,err}
	if preview.Fingerprint!=fingerprint{return result,errors.New("host state changed; generate a new plan")}
	switch spec.Kind{
	case "START_SERVICE","STOP_SERVICE","RESTART_SERVICE":
		action:=strings.ToLower(strings.TrimSuffix(spec.Kind,"_SERVICE"))
		_,err=hostRun(ctx,"systemctl",action,spec.Unit)
	case "VACUUM_JOURNAL":_,err=hostRun(ctx,"journalctl",fmt.Sprintf("--vacuum-time=%dd",spec.Days))
	case "CLEAN_APT_CACHE":_,err=hostRun(ctx,"apt-get","clean")
	case "REFRESH_APT_INDEX":_,err=hostRun(ctx,"apt-get","-o","Acquire::Retries=1","-o","Acquire::http::Timeout=30","-o","Acquire::https::Timeout=30","update")
	case "UPDATE_OS":
		args:=hostAptArguments(preview.Packages)
		out,e:=hostRun(ctx,"apt-get",append([]string{"-s"},args...)...);if e!=nil{return result,e}
		exact,e:=parseHostAptPlan(out);if e!=nil||hostHash(exact)!=hostHash(preview.Packages){return result,errors.New("exact package simulation changed")}
		// The dedicated systemd unit owns the whole apt/dpkg process group.
		// An interrupted wait is an unknown outcome; never automatically retry.
		unit:="rundea-os-update-"+fingerprint[:16]
		cmdArgs:=[]string{"--unit="+unit,"--wait","--collect","--property=Type=exec","--setenv=DEBIAN_FRONTEND=noninteractive","--setenv=LC_ALL=C","/usr/bin/apt-get","-y"}
		_,err=hostRun(ctx,"systemd-run",append(cmdArgs,args...)...)
	case "REBOOT":
		result.Status="REBOOT_REQUESTED";result.BootID=preview.BootID
		_,err=hostRun(ctx,"systemd-run","--unit=rundea-host-reboot-"+fingerprint[:16],"--on-active=8s","/bin/systemctl","reboot")
	case "SYNC_PLATFORM_UPDATER":err=installUpdaterFiles(ctx,fingerprint)
	default:return result,errors.New("unsupported host maintenance action")
	}
	return result,err
}
