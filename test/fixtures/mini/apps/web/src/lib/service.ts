import { createLibrary } from '@mini/files';

const library = createLibrary();

export async function loadBook(id: string): Promise<string | null> {
  return library.books.getById(id);
}
