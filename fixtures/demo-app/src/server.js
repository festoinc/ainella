import { createNotesApp } from './app.js';

const port = Number(process.env.PORT || 3100);
const server = createNotesApp();

server.listen(port, () => {
  console.log(`Demo Notes API listening on http://localhost:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
