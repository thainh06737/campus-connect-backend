# Campus Connect backend - PostgreSQL

This replaces the SQL Server backend for cloud deployment. Existing local SQL Server records are not copied. The new database starts with 12 sample events; create an account from the app. API routes and response field names remain compatible with the mobile app.

## Render (30-day demo)

1. Render Dashboard: New > Postgres. Name campus-connect-db, region Singapore, instance Free. This database expires after 30 days. Once available, copy its Internal Database URL directly into the web service's secret environment variable DATABASE_URL. Keep both services in the same region. Never commit the URL to GitHub.
2. Upload the contents of this folder to the root of your backend GitHub repository, replacing files with the same names. Include package-lock.json and seed-events.sql. Remove the old demo-seed.sql (SQL Server syntax).
3. Render Web Service: Node, branch main, root directory empty, build command npm ci, start command npm start, instance Free, health check /api/health.
4. Startup creates the schema and inserts missing sample events in a transaction. Existing data is preserved on restart. There is no default password/account.
5. Verify /api/health returns status ok, database true, engine PostgreSQL. Set mobile EXPO_PUBLIC_API_URL to the HTTPS Render origin and rebuild the app.

Render Free services sleep when idle; allow about a minute on first access. The database expires 30 days after creation. Export data before expiry if needed; the submitted app stops working once the database is unavailable. Check current service terms before submission.

For local use: Node 22+, npm ci, set DATABASE_URL via an uncommitted .env, npm start. Calendar and local notification behavior remain on the phone and require device testing.
