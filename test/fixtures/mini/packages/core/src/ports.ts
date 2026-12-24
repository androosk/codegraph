export interface BookStore {
  getById(id: string): Promise<string | null>;
  update(id: string, title: string): Promise<void>;
}

export type Library = {
  books: BookStore;
};
