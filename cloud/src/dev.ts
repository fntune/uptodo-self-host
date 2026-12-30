import app from "./index.js";
const host = process.env.HOST ?? "127.0.0.1", port = Number(process.env.PORT ?? 3000);
app.listen(port, host, () => console.log(`UpTodo server listening on ${host}:${port}`));
