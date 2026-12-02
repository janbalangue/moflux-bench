/**
 * A verify script's check, as the script hands it to its parts: it prints PASS
 * or FAIL for one named condition and remembers a failure, so that the script
 * can exit nonzero once every check has run.
 */
export type Check = (name: string, condition: unknown, detail?: string) => void;
