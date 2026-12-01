/** The parts of a database error that are safe to log and to act on. */
export interface DatabaseErrorInfo {
  sqlState: string;
  constraint: string | undefined;
}

const MAX_CAUSES = 5;

function causes(error: unknown): Error[] {
  const chain: Error[] = [];
  let current = error;
  while (current instanceof Error && chain.length < MAX_CAUSES) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

function textField(error: object, name: string): string | undefined {
  const value: unknown = Reflect.get(error, name);
  return typeof value === 'string' ? value : undefined;
}

/** Finds the Postgres error in `error` or its causes (Drizzle wraps it). */
export function findDatabaseError(error: unknown): DatabaseErrorInfo | undefined {
  for (const candidate of causes(error)) {
    const code = textField(candidate, 'code');
    if (candidate.name === 'PostgresError' && code !== undefined) {
      return { sqlState: code, constraint: textField(candidate, 'constraint_name') };
    }
  }
  return undefined;
}

/** Codes such as ECONNREFUSED or 23505; anything longer could be data. */
function safeCode(error: Error): string | undefined {
  const code = textField(error, 'code');
  return code !== undefined && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : undefined;
}

/** Error class and code only, e.g. `PostgresError 40P01`. */
export function errorLabel(error: unknown): string {
  const chain = causes(error);
  const top = chain[0];
  if (top === undefined) return 'UnknownError';
  const code = chain.map(safeCode).find((value) => value !== undefined);
  return code === undefined ? top.name : `${top.name} ${code}`;
}

export interface ErrorDescription {
  name: string;
  code?: string;
  sqlState?: string;
  constraint?: string;
  /** Where it was thrown: the stack without its first line, which is the message. */
  stack: string[];
  cause?: ErrorDescription;
}

/**
 * An error as it may be logged. Messages are left out on purpose, because they
 * quote data: Drizzle's list every query parameter (password hashes, CV text),
 * Postgres quotes the row, `JSON.parse` quotes its input, and HTTP clients
 * quote URLs. Name, code and stack frames are enough to find the line.
 */
export function describeError(error: unknown): ErrorDescription {
  const description = causes(error).reduceRight<ErrorDescription | undefined>(
    (cause, current) => describeOne(current, cause),
    undefined,
  );
  return description ?? { name: 'UnknownError', stack: [] };
}

function describeOne(error: Error, cause: ErrorDescription | undefined): ErrorDescription {
  const database = error.name === 'PostgresError' ? findDatabaseError(error) : undefined;
  const code = database === undefined ? safeCode(error) : undefined;
  return {
    name: error.name,
    ...(code === undefined ? {} : { code }),
    ...(database === undefined ? {} : { sqlState: database.sqlState }),
    ...(database?.constraint === undefined ? {} : { constraint: database.constraint }),
    stack: (error.stack ?? '')
      .split('\n')
      .filter((line) => /^\s+at .*(:\d+:\d+\)?|<anonymous>\)?|native\)?)$/.test(line))
      .map((line) => line.trim())
      .slice(0, 12),
    ...(cause === undefined ? {} : { cause }),
  };
}
