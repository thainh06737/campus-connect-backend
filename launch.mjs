import './database.mjs';
try {
 const {initialize}=await import('./init-db.mjs');
 await initialize();
 await import('./server.mjs');
} catch(error) {
 console.error('Campus Connect could not start:',error.message);
 process.exitCode=1;
}
