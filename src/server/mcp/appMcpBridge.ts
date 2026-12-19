// Application bridge, not an externally exposed MCP HTTP transport. Each
// request owns an SDK client/server pair; neither has model capabilities.
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {z} from 'zod';
import {createZettelkastenMcpServer} from '../../services/mcp/zettelkastenStdioAdapter.js';
import {readAuthorizedProjectContext} from '../../services/mcp/projectAnalysis.js';
import type {AppMcpRequest} from '../../services/mcp/appBridgeContract.js';
import type {NormativeRetriever} from '../../services/rag/nativeNormativeContext.js';
import {assertProjectMember,ProjectMembershipError} from '../../services/auth/projectMembership.js';
import {createZkFirebaseReadAdapter,type AdminFirestoreLike} from './zkFirebaseReadAdapter.js';
import {createTypedEdgesReader} from './typedEdgesReader.js';

export class AppMcpError extends Error{
 constructor(readonly code:string,readonly status:number){super(code);}
}
export async function authorizeAppMcp(db:AdminFirestoreLike,uid:string,projectId:string,tokenTenant?:string){
 const snapshot=await db.collection('projects').doc(projectId).get();
 // Same snapshot for membership and tenant: no TOCTOU between two reads and
 // no stale positive custom-claim shortcut for this new read boundary.
 await assertProjectMember(uid,projectId,{collection:()=>({doc:()=>({get:async()=>snapshot})})});
 const data=snapshot.data();const tenantId=data?.tenantId;
 if(typeof tenantId!=='string'||!(/^[A-Za-z0-9_-]{1,200}$/).test(tenantId))throw new AppMcpError('mcp_project_scope_missing',409);
 if(tokenTenant&&tokenTenant!==tenantId)throw new ProjectMembershipError('scope denied');
 return{tenantId,projectId};
}
export async function invokeAppMcp(input:AppMcpRequest,scope:{tenantId:string;projectId:string},db:AdminFirestoreLike,retrieveNormative:NormativeRetriever,signal:AbortSignal){
 signal.throwIfAborted();
 const base=createZkFirebaseReadAdapter({firestore:db,accessibleTenants:[scope.tenantId]});
 const session=new AbortController();
 const pending=new Set<Promise<unknown>>();
 function track<T>(read:()=>Promise<T>):Promise<T>{
  session.signal.throwIfAborted();
  const work=read();pending.add(work);
  return work.then(value=>{pending.delete(work);return value;},error=>{pending.delete(work);throw error;});
 }
 const allowedProjects=[scope];
 const maxSubgraphNodes=input.action==='expandSubgraph'?Math.min(input.maxNodes,25):15;
 const projectNode=(row:{id:string;type:string;title:string;description:string;severity?:string})=>({
  id:row.id,type:row.type,title:row.title,description:row.description,severity:row.severity,
  tenantId:scope.tenantId,projectId:scope.projectId,tags:[] as string[],connections:[] as string[],
 });
 const zk={
  listAccessibleTenants:async()=>[scope.tenantId],
  getNode:(_tenantId:string,nodeId:string)=>track(async()=>{
   const node=await base.getNode(scope.tenantId,nodeId);
   if(!node||(node.projectId&&node.projectId!==scope.projectId)||(node.tenantId&&node.tenantId!==scope.tenantId))return null;
   return projectNode(node);
  }),
  expandSubgraph:(_tenantId:string,rootNodeId:string,depth:number)=>track(async()=>{
   const clampedDepth=Math.min(Math.max(1,Math.trunc(depth||1)),2);
   const nodes=await base.expandSubgraph(scope.tenantId,rootNodeId,clampedDepth,scope.projectId);
   return nodes
    .filter(n=>(!n.projectId||n.projectId===scope.projectId)&&(!n.tenantId||n.tenantId===scope.tenantId))
    .slice(0,maxSubgraphNodes)
    .map(projectNode);
  }),
  listNodes:()=>track(async()=>{
   const rows=await readAuthorizedProjectContext(scope.tenantId,scope.projectId,{zk:base,allowedProjects});
   return rows.map(projectNode);
  }),
 };
 const edgeReader=createTypedEdgesReader({firestore:db,accessibleTenants:[scope.tenantId],allowedProjects});
 const server=createZettelkastenMcpServer({zk,samplingProjects:allowedProjects,
  retrieveNormative:query=>track(()=>retrieveNormative(query)),readEdges:args=>track(()=>edgeReader(args))});
 const client=new Client({name:'guardian-app-read-only',version:'1'},{capabilities:{}});
 const [a,b]=InMemoryTransport.createLinkedPair();
 const relayAbort=()=>session.abort();
 signal.addEventListener('abort',relayAbort,{once:true});
 if(signal.aborted)session.abort();
 const options={signal:session.signal,timeout:12_000};
 try{
  await server.connect(b);session.signal.throwIfAborted();await client.connect(a,options);session.signal.throwIfAborted();
  let result:unknown;
  if(input.action==='catalog'){
   const tools=await client.listTools(undefined,options);const prompts=await client.listPrompts(undefined,options);
   result={tools:tools.tools.filter(t=>['zk.listNodes','zk.getNode','zk.expandSubgraph','zk.listEdges','legal.searchNormative'].includes(t.name)),prompts:prompts.prompts};
  }else if(input.action==='preparePrompt'){
   result=await client.getPrompt({name:input.name,arguments:{...scope,input:input.input}},options);
  }else{
   const name=input.action==='listRecords'
    ?'zk.listNodes'
    :input.action==='getRecord'
     ?'zk.getNode'
     :input.action==='expandSubgraph'
      ?'zk.expandSubgraph'
      :input.action==='listRelations'
       ?'zk.listEdges'
       :'legal.searchNormative';
   const args=input.action==='searchNormative'
    ?{tenantId:scope.tenantId,query:input.query}
    :input.action==='getRecord'
     ?{tenantId:scope.tenantId,nodeId:input.nodeId}
     :input.action==='expandSubgraph'
      ?{tenantId:scope.tenantId,rootNodeId:input.nodeId,depth:input.depth,projectId:scope.projectId}
      :{...scope,limit:input.action==='listRelations'?25:12};
   const reply=await client.callTool({name,arguments:args},undefined,options);
   if(reply.isError)throw new AppMcpError('mcp_operation_failed',503);
   const checked=z.object({content:z.array(z.object({type:z.literal('text'),text:z.string()})).length(1)}).safeParse(reply);
   if(!checked.success)throw new AppMcpError('mcp_invalid_result',502);
   result=JSON.parse(checked.data.content[0].text);
  }
  session.signal.throwIfAborted();
  if(new TextEncoder().encode(JSON.stringify(result)).byteLength>256*1024)throw new AppMcpError('mcp_result_too_large',502);
  return{protocol:'mcp-sdk' as const,mode:'internal-read-only' as const,action:input.action,
   projection:{nodeLimit:12,adjacency:'omitted',tags:'omitted'},result};
 }catch(error){
  if(error instanceof AppMcpError)throw error;
  // Only an allowlisted marker changes status. Never expose SDK messages,
  // source content, paths, credentials or responses in logs/errors.
  if(error instanceof Error&&error.message.includes('mcp_prompt_invalid_arguments'))throw new AppMcpError('mcp_invalid_prompt_input',400);
  throw new AppMcpError('mcp_operation_failed',503);
 }finally{
  session.abort();signal.removeEventListener('abort',relayAbort);
  await Promise.allSettled([client.close(),server.close()]);
  // SDK cancellation rejects the client promise, not an already-running store
  // callback. Keep the route's capacity slot until those callbacks truly settle.
  await Promise.allSettled([...pending]);
 }
}
