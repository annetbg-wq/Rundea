package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestHostMountInfoPreservesEscapedMounts(t *testing.T) {
	input:=`18 1 8:1 / / rw - ext4 /dev/sda1 rw
20 18 8:2 / /mnt/my\040disk rw - xfs /dev/sdb1 rw
23 18 0:22 / /proc rw - proc proc rw`
	m,e:=hostMountInfo(input)
	if e!=nil||len(m)!=3||m[1].Path!="/mnt/my disk"||m[1].FSType!="xfs"{t.Fatalf("unexpected mount inventory %#v %v",m,e)}
	if _,e:=hostMountInfo("bad");e==nil{t.Fatal("malformed input accepted")}
}
func TestHostCategorySeparatesDockerAndPersistentData(t *testing.T) {
	cases:=map[string]string{
		"/var/lib/docker/overlay2/a/diff/file":"docker-layers",
		"/var/lib/docker/containers/abc/abc-json.log":"docker-container-logs",
		"/var/lib/docker/volumes/db/_data/file":"docker-volumes",
		"/var/lib/docker/buildkit/meta":"docker-build-cache",
		"/var/lib/containerd/io.containerd.snapshotter":"containerd",
		"/var/lib/rundea-platform-updater/backups/db.dump":"platform-checkpoints",
		"/opt/rundea/agent/deployments/id/source":"agent-deployments",
		"/var/log/journal/a":"journal",
		"/var/log/syslog":"system-logs",
		"/var/cache/apt/archive":"system-cache",
		"/var/tmp/file":"temporary",
		"/var/lib/docker-not-owned":"other-var-lib",
	}
	for p,want:=range cases{if got:=hostCategory(p,"/var/lib/docker","/opt/rundea/agent");got!=want{t.Fatalf("%s: got %s want %s",p,got,want)}}
}
func TestHostScanCountsAllocatedHardlinksOnceAndSkipsMountsAndSymlinks(t *testing.T) {
	root:=t.TempDir()
	data:=filepath.Join(root,"data")
	if err:=os.Mkdir(data,0700);err!=nil{t.Fatal(err)}
	file:=filepath.Join(data,"file")
	if err:=os.WriteFile(file,[]byte(strings.Repeat("x",16384)),0600);err!=nil{t.Fatal(err)}
	if err:=os.Link(file,filepath.Join(data,"alias"));err!=nil{t.Fatal(err)}
	skipped:=filepath.Join(root,"mount")
	if err:=os.Mkdir(skipped,0700);err!=nil{t.Fatal(err)}
	if err:=os.WriteFile(filepath.Join(skipped,"ignored"),[]byte(strings.Repeat("y",65536)),0600);err!=nil{t.Fatal(err)}
	if err:=os.Symlink(skipped,filepath.Join(root,"link"));err!=nil{t.Fatal(err)}
	f,dev,err:=hostFilesystemStats(hostMount{Path:root,FSType:"test"})
	if err!=nil{t.Fatal(err)}
	scan:=hostScan{ctx:context.Background(),mountPoints:map[string]bool{skipped:true},remaining:100,docker:data}
	scan.scan(root,dev,&f)
	allocated:=func(path string)uint64{info,e:=os.Lstat(path);if e!=nil{t.Fatal(e)};return uint64(info.Sys().(*syscall.Stat_t).Blocks)*512}
	expected:=allocated(file)+allocated(data)+allocated(root)+allocated(filepath.Join(root,"link"))
	if f.ScannedBytes!=expected||!f.Complete||f.Entries!=5{t.Fatalf("expected %d allocated and 5 entries: %#v",expected,f)}
	// The scan must never claim a capped or timed-out traversal as complete.
	f2:=hostFilesystem{}
	ctx,cancel:=context.WithCancel(context.Background());cancel()
	scan=hostScan{ctx:ctx,remaining:100}
	scan.scan(root,dev,&f2)
	if f2.Complete{t.Fatal("canceled scan marked complete")}
	f3:=hostFilesystem{}
	scan=hostScan{ctx:context.Background(),remaining:1}
	scan.scan(root,dev,&f3)
	if f3.Complete{t.Fatal("entry-limited scan marked complete")}
}
func TestHostImagesIncludeHiddenAndDeduplicateIdentities(t *testing.T){
	id1:="sha256:"+strings.Repeat("a",64);id2:="sha256:"+strings.Repeat("b",64)
	r:=func(_ context.Context,args ...string)(string,error){
		v:=id1+"|repo|tag|1MB\n"+id1+"|repo|alias|1MB"
		if strings.Contains(strings.Join(args," "),"--all"){v+="\n"+id2+"|<none>|<none>|2MB"}
		return v,nil
	}
	out,err:=hostAllImages(context.Background(),r)
	if err!=nil||out.TopLevelUnique!=1||out.AllUnique!=2||out.HiddenUnique!=1||len(out.Images)!=3||out.Images[2].TopLevel{t.Fatalf("bad inventory %#v %v",out,err)}
	bad:=func(_ context.Context,args ...string)(string,error){if strings.Contains(strings.Join(args," "),"--all"){return "",nil};return id1+"|repo|tag|1MB",nil}
	if _,err:=hostAllImages(context.Background(),bad);err==nil{t.Fatal("inconsistent image listing accepted")}
}
