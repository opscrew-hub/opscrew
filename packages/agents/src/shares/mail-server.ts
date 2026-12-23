/** Why the server of `name`, a mail server (feature 103), takes no other app. */
export function mailServerAlone(name: string): string {
  return `${name} is a mail server, which runs alone on its server: three of mailcow's containers can control the whole server.`;
}
