/** HTTP Basic auth header value. `btoa` exists in both Workers and Node 22. */
export function basicAuth(user: string, password: string): string {
  return 'Basic ' + btoa(`${user}:${password}`);
}
