import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {connect,transaction} from './database.mjs';
export async function initialize() {
 const pool=await connect();
 try {
  await transaction(pool,async client=>{
   await client.query('SELECT pg_advisory_xact_lock(646231)');
   await client.query(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
   await client.query(readFileSync(new URL('./seed-events.sql',import.meta.url),'utf8'));
  });
  console.log('PostgreSQL schema ready; 12 sample events available.');
 } finally {await pool.end();}
}
if(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
 initialize().catch(error=>{console.error('Database initialization failed:',error.message);process.exitCode=1;});
}
