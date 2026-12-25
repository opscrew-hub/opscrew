/**
 * A Caddy or nginx site without the lines of `opscrew maintenance` (feature 107), for tests of what the
 * site does while the app is open.
 */
export function withoutClosed(site: string): string {
  return (
    site
      // Caddy: the named route above the site, and the check inside it.
      .replace(/^&\(opscrew_closed_[^)]*\) \{\n[\s\S]*?^\}\n\n/gm, "")
      .replace(
        /^\t# While this app is closed .*\n\t@opscrew_closed file \{\n[^}]*\}\n\tinvoke @opscrew_closed .*\n/gm,
        "",
      )
      // Caddy redirects before it looks for the page, but for a redirect in a `handle`.
      .replace(/^\thandle \{\n\t(\tredir .* 308\n)\t\}\n/gm, "$1")
      // nginx: from the note to the end of the last location.
      .replace(
        /^\t# While this app is closed .*\n\terror_page 554 [\s\S]*?^\tlocation @opscrew_closed \{\n[\s\S]*?^\t\}\n/gm,
        "",
      )
  );
}
