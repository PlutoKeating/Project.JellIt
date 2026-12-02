// TLS termination for the protected CLI rehearsal only. Forward the exact URL
// and If-Match to loopback workerd. No path rewrite or production connection.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createServer} from 'node:https';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';

const exec=promisify(execFile);
export async function gcCLI(dir, origin) {
  assert.equal(new URL(origin).hostname,'127.0.0.1');
  const cert=join(dir,'loopback.crt'),key=join(dir,'loopback.key');
  await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-out',cert,'-keyout',key]);
  const paths=[];
  const server=createServer({cert:await readFile(cert),key:await readFile(key)},async(req,res)=>{
    paths.push([req.method,req.url]);
    if(!['/api/internal/releases/state','/api/internal/releases/gc'].includes(req.url)) return res.writeHead(404).end();
    const chunks=[];for await(const chunk of req) chunks.push(chunk);
    const headers={authorization:req.headers.authorization};
    if(req.headers['if-match']) headers['if-match']=req.headers['if-match'];
    const r=await fetch(origin+req.url,{method:req.method,headers,body:chunks.length?Buffer.concat(chunks):undefined});
    res.writeHead(r.status,{'content-type':'application/json'}).end(await r.text());
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const {stdout}=await exec(process.execPath,['scripts/release-api/runner.mjs','--gc'],{env:{
      NODE_EXTRA_CA_CERTS:cert,JELLIT_PUBLISH_TOKEN:'local-ci',JELLIT_PUBLISH_ORIGIN:`https://127.0.0.1:${server.address().port}`,
    }});
    assert.match(stdout,/GC confirmed: generation 4/);
    assert.deepEqual(paths,[['GET','/api/internal/releases/state'],['POST','/api/internal/releases/gc']]);
    console.log('CLI --gc (TLS checked, no path rewrite):',paths,stdout.trim());
  } finally {await new Promise(resolve=>server.close(resolve))}
}
