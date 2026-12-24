// 从插件仓库根目录执行 node scripts/contract-check.mjs。仅加载纯函数，不运行外部命令。
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
const fromRepo = name => import(pathToFileURL(resolve('lib/cli',name+'.js')))
const {buildCliArgv}=await fromRepo('argv')
const {runCli}=await fromRepo('run')
let failures=0
function check(name,actual,expected){
 const ok=isDeepStrictEqual(actual,expected)
 console.log(ok?'PASS':'GAP',name,JSON.stringify({actual,expected}))
 if(!ok) failures++
}
const bin='fast-https'
for(const [op,args,tokens] of [
 ['version',[],['service','version']],
 ['config test',[],['config','validate']],
 ['cert check',['demo.example'],['cert','check','--domain','demo.example']],
 ['service status',[],['service','status']]]){
 check(op,buildCliArgv(bin,op,args),[bin,...tokens,'--json'])
}
// 基于 Fast-Https a0183b9 的合成样本，非真机采集。验证 runCli 边界。
async function parse(command,body,exitCode=0){
 const fake={execCli:async()=>({stdout:JSON.stringify(body),stderr:'',exitCode,timedOut:false})}
 return (await runCli(fake,buildCliArgv(bin,command),new AbortController().signal)).envelope
}
const path={config:'/lab/config.json',log:'/lab/log',cert:'/lab/cert',pid:'/lab/pid',root_crt:'/lab/root.crt',state:'/lab/state'}
const found=await parse('config path',path)
check('path',found.data?.config??null,path.config)
const ver=await parse('version',{ok:true,command:'service.version',request_id:null,data:{cli_version:'1.2.3',server_version:null},warnings:['server_version unavailable: runtime snapshot unreachable']})
check('cli version',ver.cliVersion,'1.2.3')
check('server unknown',ver.serverVersion,null)
const invalid=await parse('config test',{ok:false,command:'config.validate',request_id:null,error:{code:'CONFIG_INVALID',message:'fixture',details:[]}},5)
check('validation error',invalid.error?.code,'CONFIG_INVALID')
console.log('gaps:',failures,'/ 8')
process.exitCode=failures?1:0
