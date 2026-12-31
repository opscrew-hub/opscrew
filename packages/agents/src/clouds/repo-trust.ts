/**
 * How a managed cloud's login says whose deploys may sign in. Each cloud's facts name its form
 * (`CloudFacts.repoTrust`), and `../shared/token-subject` settles which repository that is.
 */

/** A repository as a login has it: `text` is `name`, with the ids in it when it has them. */
export interface LoginRepo {
  readonly text: string;
  readonly name: string;
  /** The repository's own id, which it keeps when it is renamed or transferred. */
  readonly id?: string;
}

export interface RepoTrust {
  /**
   * What the login compares: the subject of GitHub's token, in the form GitHub writes it for this
   * repository (`acme/shop` or `acme@12/shop@34`), or the repository's name and its own id, which
   * every token has beside the subject (`acme/shop@34`).
   */
  readonly by: "subject" | "id";
  /** The repositories that the text of an infrastructure file trusts. */
  readonly inFile: (text: string) => LoginRepo[];
  /**
   * Whose deploys may sign in, by the values that a plan has for a resource; `text` is for the
   * approval. Only a whole value counts, never a part of a longer text, which could hold a secret.
   */
  readonly inPlan: (value: unknown) => LoginRepo[];
}

/** `acme/shop` or `acme@12/shop@34`: nothing else goes into the infrastructure's files. */
const SUBJECT_REPO = /^([\w.-]+)(?:@(\d+))?\/([\w.-]+)(?:@(\d+))?$/;

/** The repository that a subject names as `text`; `undefined` for any other text. */
export function readSubjectRepo(text: string): LoginRepo | undefined {
  const [, owner, ownerId, repo, id] = SUBJECT_REPO.exec(text) ?? [];
  if (owner === undefined || (ownerId === undefined) !== (id === undefined)) return undefined;
  return { text, name: `${owner}/${repo}`, ...(id === undefined ? {} : { id }) };
}

/** The repository `name` with its own id beside it, for a login that compares both. */
export function repoWithId(name: string, id: string | undefined): LoginRepo {
  return id === undefined ? { text: name, name } : { text: `${name}@${id}`, name, id };
}

/** A repository in words: `acme/shop (ID 34)`. */
export function repoInWords({ name, id }: Pick<LoginRepo, "name" | "id">): string {
  return id === undefined ? name : `${name} (ID ${id})`;
}

/** The name and the id in {@link repoWithId}'s text. */
export function readRepoWithId(text: string): { readonly name: string; readonly id?: string } {
  const [name = "", id] = text.split("@");
  return { name, ...(id === undefined ? {} : { id }) };
}

/** A login that is bound to the subject of GitHub's tokens. */
export const BY_SUBJECT: RepoTrust = {
  by: "subject",
  inFile: (text) =>
    [...text.matchAll(/"repo:([^":\s]+):(?:environment|ref):/g)].flatMap(
      ([, found = ""]) => readSubjectRepo(found) ?? [],
    ),
  // Also inside a policy that is JSON text itself.
  inPlan: (value) =>
    (
      JSON.stringify(value ?? null).match(
        /(?<=")repo:[\w.@-]+\/[\w.@-]+:(?:environment|ref):[^"\\\s]+(?=\\*")/g,
      ) ?? []
    ).map((subject) => ({ text: subject, name: subject })),
};
