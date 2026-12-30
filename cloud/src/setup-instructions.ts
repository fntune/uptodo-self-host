export function setupInstructions(token: string, origin?: string): string {
  return [
    "Create your first UpTodo account on your own server.",
    "Keep this file private. The registration key works once and expires in 24 hours.",
    ...(origin ? ["", "For a web account, open the link below.", `${origin}/app#setup/${token}`] : []),
    "",
    "To use the Apple app, create the account there first. Select Your own server, then Create account.",
    "Copy the next line into Registration key.",
    token,
    "Open /health on your server to replace an expired key.",
    "",
  ].join("\n");
}
