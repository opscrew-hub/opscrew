/** What core gives the renderers for the app's release command, with what GitHub would evaluate. */
export const RELEASE = {
  command: ["bin/migrate", "--to=${{ secrets.X }}"],
  program: "# core's own part\nimport json",
};
