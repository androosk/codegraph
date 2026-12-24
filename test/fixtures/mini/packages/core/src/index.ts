export type { BookStore, Library } from './ports';

export enum Format {
  paper = 'paper',
}

export function describeFormat(format: Format): string {
  return `format:${format}`;
}
