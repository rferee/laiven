# Laiven — Claude Code Instructions

Laiven is a self-hosted conlang (constructed language) management platform.

## Architecture

```
laiven/
├── server/          # Fastify + TypeScript + Drizzle ORM + PostgreSQL + Redis
├── client/          # Vite + React + TypeScript + Mantine v7 + React Flow
├── docker-compose.yml         # Dev: PostgreSQL + Redis
├── docker-compose.test.yml    # Tests: throwaway PostgreSQL + Redis
├── docker-compose.deploy.yml  # Deployment example
└── .gitlab-ci.yml             # CI pipeline
```

**Backend** runs on port 3001. **Frontend** dev server on 5173, production build served via Nginx.

## Getting started (dev)

```bash
cp .env.example .env

sudo docker compose up -d

cd server && npm install
npm run db:migrate
npm run db:seed                # refuses a non-empty DB; npm run db:seed -- --reset wipes and reseeds
npm run dev

cd client && npm install
npm run dev
```

Seed credentials: `admin@laiven.local` / `admin123!`

## Testing

```bash
sudo docker compose -f docker-compose.test.yml up -d
cd server && npm test
cd client && npm test
```

`npm test` is `vitest run`; `npm run test:watch` watches. Backend tests use their own disposable PostgreSQL + Redis from `docker-compose.test.yml` (`TEST_DATABASE_URL`, `TEST_REDIS_URL`), never the development database. Frontend tests use jsdom + mocks. The backend builds its database from the migrations and seeds it. Rate limiter is mocked in tests.

## Deployment

- `docker-compose.deploy.yml` — example for production deployment, configured by a `.env` beside it; `LAIVEN_TAG` is required, and every server setting in that file reaches the server
- `.gitlab-ci.yml` — type-checks, tests, and builds and publishes Docker images; it does not deploy
- Server listens on `0.0.0.0:3001` and applies migrations at startup; its image defaults to `NODE_ENV=production`, which requires HTTPS for logins to work
- Client builds to `client/dist/`, served by Nginx on port 80 as a non-root user; `API_UPSTREAM` (default `laiven-server:3001`) points it at the server
- Environment variables in `.env` (see `.env.example`, which lists all of them)
