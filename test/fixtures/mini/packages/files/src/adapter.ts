import { readFileSync } from 'node:fs';
import type { BookStore, Library } from '@mini/core/ports';
import { describeFormat, Format } from '@mini/core';

function readRecord(id: string): string | null {
  return readFileSync(`/tmp/${id}`, 'utf8') || null;
}

export function createFileStore(): BookStore {
  return {
    getById: async (id) => readRecord(id),
    async update(id, title) {
      void describeFormat(Format.paper);
      void id;
      void title;
    },
  };
}

export class CachedStore implements BookStore {
  async getById(id: string): Promise<string | null> {
    return readRecord(id);
  }
  async update(): Promise<void> {}
}

export function createLibrary(): Library {
  return { books: createFileStore() };
}
