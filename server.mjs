import { createServer } from 'node:http';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFileSync, statSync, createReadStream } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { connect, query, transaction } from './database.mjs';

const pool = await connect();
pool.on('error', error => console.error('PostgreSQL pool error:', error.message));
const run = (statement, parameters) => query(pool, statement, parameters);
const first = async (statement, parameters) => (await run(statement, parameters)).recordset[0];
const duplicateKey = error => error.code === '23505';

const derive = promisify(scrypt);
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const string = value => typeof value === 'string' ? value.trim() : '';
async function body(req, limit = 8192) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      // Drain the request without retaining additional bytes.
      continue;
    }
    chunks.push(chunk);
  }
  if (size > limit) fail(413, 'Request is too large.');
  try {
    const parsed = JSON.parse(Buffer.concat(chunks));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    fail(400, 'Expected a JSON object.');
  }
}
function readAvatar(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 350000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    fail(400, 'Choose a JPEG profile photo up to 250 KB.');
  }
  const jpeg = Buffer.from(value, 'base64');
  if (jpeg.length < 8 || jpeg.length > 256000 || jpeg[0] !== 255 || jpeg[1] !== 216 ||
      jpeg[jpeg.length - 2] !== 255 || jpeg[jpeg.length - 1] !== 217) {
    fail(400, 'Choose a JPEG profile photo up to 250 KB.');
  }
  return jpeg;
}

async function signIn(user) {
  const token = randomBytes(32).toString('hex');
  await run(`DELETE FROM sessions WHERE expires <= CURRENT_TIMESTAMP;
    INSERT INTO sessions (token_hash, user_id, expires)
    VALUES (@tokenHash, @userId, (CURRENT_TIMESTAMP + INTERVAL '7 days'));`,
    { tokenHash: hash(token), userId: user.id });
  return { token, user: {
    id: user.id, email: user.email, name: user.name, hasAvatar: Boolean(user.avatar_jpeg)
  } };
}
async function auth(req) {
  const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!token) fail(401, 'Please sign in.');
  const tokenHash = hash(token);
  const session = await first('SELECT user_id FROM sessions WHERE token_hash = @tokenHash AND expires > CURRENT_TIMESTAMP', { tokenHash });
  if (!session) fail(401, 'Please sign in again.');
  return { id: session.user_id, tokenHash };
}

const sessionOptions = `WITH session_options AS (
  SELECT e.id AS event_id, date_trunc('milliseconds',e.starts_at) + day.n * INTERVAL '1 day' AS starts_at,
    e.capacity - COALESCE((SELECT SUM(r.guest_count) FROM rsvps r WHERE r.event_id=e.id
      AND r.session_at=date_trunc('milliseconds',e.starts_at) + day.n * INTERVAL '1 day'),0) AS seats_left
  FROM events e CROSS JOIN LATERAL generate_series(0,e.duration_days-1) AS day(n)
) `;
const eventQuery = sessionOptions + `SELECT e.*,
  e.starts_at AS series_starts_at,
  date_trunc('milliseconds',e.starts_at) + (e.duration_days-1)*INTERVAL '1 day' AS registration_closes_at,
  COALESCE(mine.session_at,next_session.starts_at,date_trunc('milliseconds',e.starts_at) + (e.duration_days-1)*INTERVAL '1 day') AS starts_at,
  mine.session_at AS booking_session_at,
  (SELECT json_agg(json_build_object('starts_at',s.starts_at,'seats_left',s.seats_left) ORDER BY s.starts_at)
    FROM session_options s WHERE s.event_id=e.id) AS sessions,
  CASE WHEN EXISTS (SELECT 1 FROM saved WHERE user_id = @userId AND event_id = e.id) THEN 1 ELSE 0 END AS saved,
  CASE WHEN mine.user_id IS NOT NULL THEN 1 ELSE 0 END AS attending,
  COALESCE(selected.seats_left,0) AS seats_left,
  mine.guest_count AS booking_guest_count, mine.arrival_at, mine.accessibility_support,
  mine.reservation_note, mine.created_at AS reservation_created_at
  FROM events e
  LEFT JOIN rsvps mine ON mine.event_id = e.id AND mine.user_id = @userId
  LEFT JOIN LATERAL (SELECT s.* FROM session_options s WHERE s.event_id=e.id AND s.starts_at>CURRENT_TIMESTAMP
    ORDER BY (s.seats_left>0) DESC,s.starts_at LIMIT 1) next_session ON true
  LEFT JOIN session_options selected ON selected.event_id=e.id AND selected.starts_at=COALESCE(mine.session_at,next_session.starts_at)`;

async function reserve(eventId, userId, booking) {
  await transaction(pool, async client => {
    const event = (await client.query('SELECT * FROM events WHERE id=$1 FOR UPDATE',[eventId])).rows[0];
    if (!event) fail(404,'Event not found.');
    const sessionAt = booking.sessionAt || new Date(event.starts_at);
    const startsAt = sessionAt.getTime();
    const dayOffset = (startsAt-new Date(event.starts_at).getTime())/86400000;
    if (!Number.isInteger(dayOffset) || dayOffset<0 || dayOffset>=event.duration_days) fail(400,'Choose a day from this event schedule.');
    if(startsAt<=Date.now()) fail(409,'This event day has already started. Choose a later day.');
    const occupied = (await client.query('SELECT COALESCE(SUM(guest_count),0)::int AS total FROM rsvps WHERE event_id=$1 AND user_id<>$2 AND session_at=$3',[eventId,userId,sessionAt])).rows[0].total;
    const arrivalAt = booking.arrivalAt.getTime();
    if (arrivalAt <= Date.now() || arrivalAt < startsAt - 30 * 60000 || arrivalAt > startsAt) {
      fail(409,'Choose a future arrival time within 30 minutes before the event starts.');
    }
    if (occupied+booking.guestCount>event.capacity) fail(409,'There are not enough seats available for your group.');
    const existing=(await client.query('SELECT session_at,checked_in_at FROM rsvps WHERE user_id=$1 AND event_id=$2',[userId,eventId])).rows[0];
    if(existing?.checked_in_at && new Date(existing.session_at).getTime()!==startsAt) fail(409,'You have already checked in. Your attendance day cannot be changed.');
    await client.query('INSERT INTO rsvps(user_id,event_id,guest_count,arrival_at,accessibility_support,reservation_note,session_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id,event_id) DO UPDATE SET guest_count=EXCLUDED.guest_count,arrival_at=EXCLUDED.arrival_at,accessibility_support=EXCLUDED.accessibility_support,reservation_note=EXCLUDED.reservation_note,session_at=EXCLUDED.session_at',[userId,eventId,booking.guestCount,booking.arrivalAt,booking.accessibilitySupport,booking.note,sessionAt]);
  });
}

async function api(req, path) {
  const method = req.method;
  if (method === 'GET' && path === '/') return [200,{name:'Campus Connect API',health:'/api/health',engine:'PostgreSQL',revision:process.env.RENDER_GIT_COMMIT?.slice(0,7)}];
  if (method === 'GET' && path === '/api/health') {
    try {
      const { connected } = await first('SELECT 1 AS connected');
      return [200, { status: 'ok', database: connected === 1, engine: 'PostgreSQL' }];
    } catch (error) {
      console.error('PostgreSQL health check failed:', error.message);
      return [503, { status: 'unavailable', database: false, engine: 'PostgreSQL' }];
    }
  }
  if (method === 'POST' && ['/api/register', '/api/login'].includes(path)) {
    const registering = path === '/api/register';
    const input = await body(req, registering ? 360000 : 8192);
    const email = string(input.email).toLowerCase();
    const password = typeof input.password === 'string' ? input.password : '';
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        password.length < 8 || password.length > 128) fail(400, 'Enter a valid email and a password of 8–128 characters.');
    if (registering) {
      const avatar = readAvatar(input.avatar);
      const name = string(input.name);
      if (name.length < 2 || name.length > 80) fail(400, 'Enter a name of 2–80 characters.');
      const salt = randomBytes(16).toString('hex');
      const key = (await derive(password, salt, 64)).toString('hex');
      let inserted;
      try {
        inserted = await first(`INSERT INTO users (name, email, password, avatar_jpeg)
          VALUES (@name, @email, @password, @avatar) RETURNING id`, { name, email, password: salt + ':' + key, avatar });
      } catch (error) {
        if (duplicateKey(error)) fail(409, 'An account already uses this email.');
        throw error;
      }
      return [201, await signIn({ id: inserted.id, email, name, avatar_jpeg: avatar })];
    }
    const user = await first('SELECT id, name, email, password, CASE WHEN avatar_jpeg IS NULL THEN 0 ELSE 1 END AS avatar_jpeg FROM users WHERE email = @email', { email });
    const [salt, key] = user?.password.split(':') ?? ['0'.repeat(32), '0'.repeat(128)];
    const actual = await derive(password, salt, 64);
    if (!user || !key || Buffer.from(key, 'hex').length !== actual.length || !timingSafeEqual(actual, Buffer.from(key, 'hex'))) fail(401, 'Email or password is incorrect.');
    return [200, await signIn(user)];
  }
  const user = await auth(req);
  if (method === 'POST' && path === '/api/logout') {
    await run('DELETE FROM sessions WHERE token_hash = @tokenHash', { tokenHash: user.tokenHash });
    return [200, { ok: true }];
  }
  if (method === 'GET' && path === '/api/profile/photo') {
    const profile = await first('SELECT avatar_jpeg FROM users WHERE id = @id', { id: user.id });
    return [200, { avatar: profile?.avatar_jpeg?.toString('base64') ?? null }];
  }
  if (method === 'GET' && path === '/api/events') {
    return [200, (await run(eventQuery + ' ORDER BY e.starts_at, e.id', { userId: user.id })).recordset];
  }

  if (path === '/api/profile') {
    if (method === 'PUT') {
      const input = await body(req, 360000);
      const name = string(input.name), major = string(input.major), interests = string(input.interests);
      if (name.length < 2 || name.length > 80 || major.length > 100 || interests.length > 300) fail(400, 'Check your profile field lengths.');
      const avatar = readAvatar(input.avatar);
      await run('UPDATE users SET name=@name,major=@major,interests=@interests,avatar_jpeg=@avatar WHERE id=@userId',
        {userId:user.id,name,major,interests,avatar});
    }
    if (method === 'GET' || method === 'PUT') {
      const profile = await first('SELECT name,email,major,interests,avatar_jpeg FROM users WHERE id=@userId',{userId:user.id});
      profile.avatar = profile.avatar_jpeg?.toString('base64') ?? null;
      delete profile.avatar_jpeg;
      profile.history = (await run('SELECT e.title,r.session_at AS starts_at,r.checked_in_at FROM rsvps r JOIN events e ON e.id=r.event_id WHERE r.user_id=@userId ORDER BY r.session_at DESC',{userId:user.id})).recordset;
      return [200,profile];
    }
  }
  if (path === '/api/feed' && method === 'GET') {
    return [200,(await run(`SELECT p.*,u.name, CASE WHEN p.user_id=@userId THEN 1 ELSE 0 END AS mine,
      (SELECT COUNT(*) FROM feed_likes l WHERE l.post_id=p.id) AS likes,
      CASE WHEN EXISTS(SELECT 1 FROM feed_likes WHERE post_id=p.id AND user_id=@userId) THEN 1 ELSE 0 END AS liked
      FROM feed_posts p JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 100`,{userId:user.id})).recordset];
  }
  if (path === '/api/feed' && method === 'POST') {
    const input=await body(req), text=string(input.body);
    if (!text || text.length>1000) fail(400,'Write a post of 1–1000 characters.');
    await run('INSERT INTO feed_posts(user_id,body) VALUES(@userId,@text)',{userId:user.id,text});
    return [201,{ok:true}];
  }
  const deletePost = path.match(/^\/api\/feed\/(\d+)$/);
  if (deletePost && method === 'PUT') {
    const input = await body(req);
    const text = string(input.body);
    if (!text || text.length > 1000) fail(400, 'Write a post of 1–1000 characters.');
    const result = await run('UPDATE feed_posts SET body=@text WHERE id=@postId AND user_id=@userId',
      {text,postId:Number(deletePost[1]),userId:user.id});
    if (!result.rowsAffected[0]) fail(404, 'Your post was not found.');
    return [200,{ok:true}];
  }
  if (deletePost && method === 'DELETE') {
    const deleted = await first('DELETE FROM feed_posts WHERE id=@postId AND user_id=@userId RETURNING id AS deleted',{postId:Number(deletePost[1]),userId:user.id});
    if (!deleted?.deleted) fail(404,'Your post was not found.');
    return [200,{ok:true}];
  }
  const feedMatch=path.match(/^\/api\/feed\/(\d+)\/(comments|like)$/);
  if (feedMatch) {
    const postId=Number(feedMatch[1]), parameters={postId,userId:user.id};
    if (!await first('SELECT id FROM feed_posts WHERE id=@postId',parameters)) fail(404,'Post not found.');
    if (feedMatch[2]==='comments') {
      if (method==='GET') return [200,(await run('SELECT c.*,u.name FROM feed_comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=@postId ORDER BY c.id',parameters)).recordset];
      if (method==='POST') {
        const input=await body(req), text=string(input.body);
        if (!text || text.length>500) fail(400,'Write a comment of 1–500 characters.');
        await run('INSERT INTO feed_comments(post_id,user_id,body) VALUES(@postId,@userId,@text)',{...parameters,text});
        return [201,{ok:true}];
      }
    } else if (method==='PUT' || method==='DELETE') {
      if (method==='DELETE') await run('DELETE FROM feed_likes WHERE post_id=@postId AND user_id=@userId',parameters);
      else try { await run('INSERT INTO feed_likes(post_id,user_id) VALUES(@postId,@userId)',parameters); } catch(error) { if(!duplicateKey(error)) throw error; }
      return [200,{ok:true}];
    }
  }
  if (path==='/api/notifications' && method==='GET') {
    return [200,(await run('SELECT * FROM notifications WHERE user_id=@userId ORDER BY id DESC LIMIT 100',{userId:user.id})).recordset];
  }
  const notificationRead = path.match(/^\/api\/notifications\/(\d+)\/read$/);
  if (notificationRead && method === 'PUT') {
    const result = await run('UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE id=@id AND user_id=@userId',
      { id: Number(notificationRead[1]), userId: user.id });
    if (!result.rowsAffected[0]) fail(404, 'Notification not found.');
    return [200, { ok: true }];
  }
  if (path==='/api/notifications/read' && method==='PUT') {
    await run('UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE user_id=@userId AND read_at IS NULL',{userId:user.id});
    return [200,{ok:true}];
  }
  if (path==='/api/waitlist' && method==='GET') {
    return [200,(await run(sessionOptions + `SELECT w.*,e.title,e.starts_at,
      COALESCE((SELECT MAX(s.seats_left) FROM session_options s WHERE s.event_id=e.id AND s.starts_at>CURRENT_TIMESTAMP),0) AS seats_left
      FROM waitlist w JOIN events e ON e.id=w.event_id WHERE w.user_id=@userId ORDER BY w.created_at`,{userId:user.id})).recordset];
  }

  const match = path.match(/^\/api\/events\/(\d+)(?:\/(saved|rsvp|comments|waitlist|check-in))?$/);
  if (!match) fail(404, 'This endpoint does not exist.');
  const eventId = Number(match[1]);
  if (!Number.isInteger(eventId) || eventId < 1 || eventId > 2147483647) fail(404, 'Event not found.');
  const action = match[2];
  const parameters = { eventId, userId: user.id };
  if (method === 'GET' && !action) {
    const event = await first(eventQuery + ' WHERE e.id = @eventId', parameters);
    if (!event) fail(404, 'Event not found.');
    const { recordset: comments } = await run(`SELECT c.id, c.body, c.rating, c.created_at, u.name
      FROM comments c JOIN users u ON c.user_id = u.id
      WHERE c.event_id = @eventId ORDER BY c.id DESC LIMIT 100`, { eventId });
    return [200, { ...event, comments }];
  }
  if (!await first('SELECT id FROM events WHERE id = @eventId', { eventId })) fail(404, 'Event not found.');

  if (action==='waitlist' && (method==='PUT' || method==='DELETE')) {
    if (method==='DELETE') await run('DELETE FROM waitlist WHERE user_id=@userId AND event_id=@eventId',parameters);
    else {
      const result = await transaction(pool,async client => {
        const event=(await client.query('SELECT * FROM events WHERE id=$1 FOR UPDATE',[eventId])).rows[0];
        const available=(await query(client,sessionOptions+'SELECT 1 FROM session_options WHERE event_id=@eventId AND starts_at>CURRENT_TIMESTAMP AND seats_left>0 LIMIT 1',{eventId})).recordset.length;
        const registered=(await client.query('SELECT 1 FROM rsvps WHERE event_id=$1 AND user_id=$2',[eventId,user.id])).rowCount;
        if(!event || new Date(event.starts_at).getTime()+(event.duration_days-1)*86400000<=Date.now() || available || registered) return {allowed:false};
        await client.query('INSERT INTO waitlist(user_id,event_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[user.id,eventId]);
        return {allowed:true};
      });
      if (!result.allowed) fail(409,'The event has available seats or you are already registered.');
    }
    return [200,{ok:true}];
  }
  if (action==='check-in' && method==='GET') {
    const registration=await first('SELECT checked_in_at FROM rsvps WHERE user_id=@userId AND event_id=@eventId',parameters);
    if (!registration) fail(403,'Register for this event first.');
    return [200,{...registration,code:'campus-checkin:'+eventId}];
  }
  if (action==='check-in' && method==='POST') {
    const input=await body(req);
    if (input.code !== 'campus-checkin:'+eventId) fail(400,'This QR belongs to another event.');
    const result=await run(`UPDATE rsvps r SET checked_in_at=COALESCE(r.checked_in_at,CURRENT_TIMESTAMP) FROM events e WHERE e.id=r.event_id AND r.user_id=@userId AND r.event_id=@eventId AND r.session_at BETWEEN (CURRENT_TIMESTAMP + INTERVAL '-3 hours') AND (CURRENT_TIMESTAMP + INTERVAL '2 hours')`,parameters);
    if (!result.rowsAffected[0]) fail(409,'Check-in opens 2 hours before the event and closes 3 hours after it starts.');
    return [200,{ok:true}];
  }
  if (action === 'saved' || action === 'rsvp') {
    if (method === 'DELETE') {
      const table = action === 'saved' ? 'saved' : 'rsvps';
      await run(`DELETE FROM ${table} WHERE user_id = @userId AND event_id = @eventId`, parameters);
      if (action==='rsvp') await run(sessionOptions + `INSERT INTO notifications(user_id,event_id,title,body)
        SELECT w.user_id,w.event_id,'A place is available','Open the event to register. Places are confirmed when you register.'
        FROM waitlist w JOIN events e ON e.id=w.event_id
        WHERE w.event_id=@eventId AND EXISTS(SELECT 1 FROM session_options s WHERE s.event_id=e.id AND s.starts_at>CURRENT_TIMESTAMP AND s.seats_left>0)
        AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.user_id=w.user_id AND n.event_id=w.event_id AND n.title='A place is available' AND n.read_at IS NULL)`,parameters);
      return [200, { ok: true }];
    }
    if (method === 'PUT') {
      if (action === 'rsvp') {
        const input = await body(req);
        const guestCount = input.guestCount;
        const arrivalAt = new Date(input.arrivalAt);
        const sessionAt = input.sessionAt == null ? null : new Date(input.sessionAt);
        if (sessionAt && !Number.isFinite(sessionAt.getTime())) fail(400,'Choose a valid event day.');
        const accessibilitySupport = input.accessibilitySupport === true;
        const note = string(input.note);
        if (!Number.isInteger(guestCount) || guestCount < 1 || guestCount > 10) fail(400, 'Choose 1 to 10 attendees.');
        if (typeof input.accessibilitySupport !== 'boolean') fail(400, 'Choose whether accessibility support is needed.');
        if (!Number.isFinite(arrivalAt.getTime())) fail(400, 'Choose a valid arrival date and time.');
        if (note.length > 300) fail(400, 'The note must be 300 characters or fewer.');
        await reserve(eventId, user.id, { guestCount, arrivalAt, sessionAt, accessibilitySupport, note: note || null });
        await run(`DELETE FROM waitlist WHERE event_id=@eventId AND user_id=@userId;
          INSERT INTO notifications(user_id,event_id,title,body) VALUES(@userId,@eventId,'Registration confirmed','Your event registration has been saved.')`,parameters);
      } else {
        try {
          await run('INSERT INTO saved (user_id, event_id) VALUES (@userId, @eventId)', parameters);
        } catch (error) {
          if (!duplicateKey(error)) throw error;
        }
      }
      return [200, { ok: true }];
    }
  }
  if (method === 'POST' && action === 'comments') {
    const input = await body(req);
    const comment = string(input.body);
    const rating = input.rating ?? null;
    if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
      fail(400, 'Choose a rating from 1 to 5 stars.');
    }
    if (!comment || comment.length > 500) fail(400, 'Enter a comment of 1–500 characters.');
    await run('INSERT INTO comments (user_id, event_id, body, rating) VALUES (@userId, @eventId, @comment, @rating)',
      { ...parameters, comment, rating });
    return [201, { ok: true }];
  }
  fail(405, 'Method not allowed.');
}

const webRoot = process.env.WEB_DIR ? resolve(process.env.WEB_DIR) : null;
const sourceZip = process.env.SOURCE_ZIP ? readFileSync(process.env.SOURCE_ZIP) : null;
const mime = { '.zip': 'application/zip', '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
  '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon' };
const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (sourceZip && req.method === 'GET' && path === '/campus-connect-source.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="campus-connect-source.zip"' });
      res.end(sourceZip);
      return;
    }
    if (webRoot && req.method === 'GET' && !path.startsWith('/api/')) {
      const target = resolve(webRoot, '.' + decodeURIComponent(path === '/' ? '/index.html' : path));
      if (target.startsWith(webRoot + sep) && statSync(target, { throwIfNoEntry: false })?.isFile()) {
        res.writeHead(200, { 'Content-Type': mime[extname(target)] || 'application/octet-stream' });
        createReadStream(target).pipe(res);
        return;
      }
    }
    // Native clients have no browser CORS restriction. Exported web uses the same origin.
    if (process.env.WEB_ORIGIN && req.headers.origin === process.env.WEB_ORIGIN) {
      res.setHeader('Access-Control-Allow-Origin', process.env.WEB_ORIGIN);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    }
    const [status, data] = await api(req, path);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  } catch (error) {
    if (!error.status) console.error(error);
    res.writeHead(error.status || 500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: error.status ? error.message : 'Server error.' }));
  }
});
server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log('Campus Connect API listening on port', server.address().port));
