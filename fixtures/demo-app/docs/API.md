# Notes API Contract

## Create a note

`POST /notes`

Request body:

```json
{ "title": "Buy milk", "body": "Optional body text" }
```

Success response: `201 Created`

```json
{
  "id": "note_...",
  "title": "Buy milk",
  "body": "Optional body text",
  "created_at": "2026-01-01T00:00:00.000Z"
}
```

The API generates the `id` and `created_at` fields. `body` is optional and defaults to an empty string.

## Validation

- `title` is required and must be a non-empty string after trimming.
- A missing, empty or whitespace-only title returns `422 Unprocessable Entity`.
- Invalid JSON returns `400 Bad Request`.

## Error format

Errors return a JSON object:

```json
{ "error": "validation_error", "message": "title is required" }
```

## List notes

`GET /notes`

Success response: `200 OK` with a JSON array of notes ordered newest first.

## Get a note

`GET /notes/:id`

- Found: `200 OK` with the note object.
- Not found: `404 Not Found` with the standard error format.

## Delete a note

`DELETE /notes/:id`

- Deleted: `204 No Content`.
- Not found: `404 Not Found` with the standard error format.
