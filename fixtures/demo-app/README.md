# Demo Notes API

## Project overview

A tiny in-memory Notes API used as the target project for the Remote AI Manager demo. It exposes a small HTTP API for creating, listing, reading and deleting notes, plus a health endpoint.

## Endpoints

- `GET /health`
- `GET /notes`
- `POST /notes`
- `GET /notes/:id`
- `DELETE /notes/:id`

See [docs/API.md](docs/API.md) for the full API contract.

## Run locally

```bash
npm start
```

The server listens on `PORT` (default `3100`).

## Test

```bash
npm test
```
