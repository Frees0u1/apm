export function compareQueue<T extends { number: number; labels?: unknown }>(catalog: { name: string; group: string }[]): (a: T, b: T) => number;
