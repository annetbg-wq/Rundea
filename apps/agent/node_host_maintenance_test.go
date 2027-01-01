package main
import (
 "archive/tar"
 "bytes"
 "testing"
)
func TestHostAPTPlanRequiresExactExistingPackages(t *testing.T){
 valid:="Inst curl [8.1] (8.2-1 Debian:stable [amd64])\nInst libssl3:amd64 [3.1] (3.2+deb12u1 Debian:stable [amd64])\nConf curl (8.2-1 Debian:stable [amd64])"
 packages,err:=parseHostAptPlan(valid)
 if err!=nil||len(packages)!=2||packages[0].Name!="curl"||packages[0].Version!="8.2-1"{t.Fatalf("unexpected package plan: %#v %v",packages,err)}
 for _,bad:=range []string{"Remv curl [8.1]","Inst newpkg (1.0 Debian:stable [amd64])","Inst --flag [1] (2 Debian)","Inst curl [1] (2 Debian)\nInst curl [1] (2 Debian)"}{
  if _,err:=parseHostAptPlan(bad);err==nil{t.Fatalf("accepted %q",bad)}
 }
}
func TestLocalServiceAllowlistProtectsControlPlane(t *testing.T){
 t.Setenv("RUNDEA_HOST_MANAGED_UNITS","example.service,docker.service,rundea-agent.service,sshd.service")
 if !hostAllowedUnit("example.service"){t.Fatal("locally authorized service denied")}
 for _,bad:=range []string{"docker.service","rundea-agent.service","sshd.service","other.service","--evil.service","example@x.service","example.service;cat"}{
  if hostAllowedUnit(bad){t.Fatalf("unsafe unit accepted: %s",bad)}
 }
}
func TestUpdaterArchiveOnlyFixedRegularFile(t *testing.T){
 archive:=func(name string,kind byte)[]byte{
  var b bytes.Buffer;w:=tar.NewWriter(&b);payload:=[]byte("print('ok')\n");size:=int64(len(payload));if kind!=tar.TypeReg{size=0}
  if err:=w.WriteHeader(&tar.Header{Name:name,Mode:0600,Typeflag:kind,Size:size,Linkname:"/etc/passwd"});err!=nil{t.Fatal(err)}
  if size>0{_,_=w.Write(payload)};_=w.Close();return b.Bytes()
 }
 if got,err:=updaterArchiveFile(archive("platform_updater.py",tar.TypeReg),"platform_updater.py");err!=nil||len(got)==0{t.Fatalf("valid bundle rejected: %v",err)}
 for _,bad:=range [][]byte{archive("../platform_updater.py",tar.TypeReg),archive("platform_updater.py",tar.TypeSymlink)}{
  if _,err:=updaterArchiveFile(bad,"platform_updater.py");err==nil{t.Fatal("unsafe archive accepted")}
 }
}

func TestLegacyStorageTransportOmitsNewStrictFields(t *testing.T){
 code,count:=1,0
 sample:=nodeStorageSnapshot{Images:[]storageImage{{Tag:"x",PlatformRevision:"revision",PlatformProof:"oci-label",PlatformLegacyCandidate:true}},
  Containers:[]storageContainer{{Name:"x",StateStatus:"exited",ExitCode:&code,MountCount:&count,CreatedAt:"created",FinishedAt:"finished"}}}
 sample.legacyTransport()
 if sample.Images[0].PlatformProof!=""||sample.Images[0].PlatformLegacyCandidate||sample.Images[0].PlatformRevision!="revision"||sample.Containers[0].ExitCode!=nil||sample.Containers[0].MountCount!=nil||sample.Containers[0].StateStatus!=""||sample.Containers[0].CreatedAt!=""||sample.Containers[0].FinishedAt!=""{t.Fatal("legacy strict schema received new fields or lost existing proof")}
}
