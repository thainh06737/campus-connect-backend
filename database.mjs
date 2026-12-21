import pg from 'pg';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const envFile = fileURLToPath(new URL('./.env',import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
pg.types.setTypeParser(20, value=>Number(value));
export async function connect() {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to your PostgreSQL connection string.');
  const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:5,connectionTimeoutMillis:30000,idleTimeoutMillis:30000});
  try { await pool.query('SELECT 1'); return pool; }
  catch(error) { await pool.end(); throw error; }
}
export async function query(connection,statement,parameters={}) {
  let result={rows:[],rowCount:0};
  for(const part of statement.split(';').filter(part=>part.trim())) {
    const values=[],indexes=new Map();
    const text=part.replace(/@([A-Za-z][A-Za-z0-9]*)/g,(_,name)=>{
      if(!Object.hasOwn(parameters,name)) throw new Error('Missing query parameter: '+name);
      if(!indexes.has(name)) {values.push(parameters[name]);indexes.set(name,values.length);}
      return '$'+indexes.get(name);
    });
    result=await connection.query(text,values);
  }
  return {recordset:result.rows,rowsAffected:[result.rowCount]};
}
export async function transaction(pool,operation) {
  const client=await pool.connect();
  try { await client.query('BEGIN'); const result=await operation(client); await client.query('COMMIT'); return result; }
  catch(error) { await client.query('ROLLBACK'); throw error; }
  finally {client.release();}
}
