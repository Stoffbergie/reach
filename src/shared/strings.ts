export function quoteShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function quotePowerShell(value: string): string {
  return `"${value.replace(/[`$"\u201C\u201D\u201E]/g, "`$&")}"`;
}
