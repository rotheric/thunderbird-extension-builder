// AC-ARCH-4: the semantic search service contract, unmodified, against two VectorStore implementations.
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createIndexedDbVectorStore } from "../../src/adapters/indexeddb/vector-store";
import { searchServiceContract } from "../contracts/search-service.contract";
import { createInMemoryVectorStore, type VectorBacking } from "../doubles/vector-store";

searchServiceContract("in-memory VectorStore double", () => {
  const backing: VectorBacking = new Map();
  return { open: () => createInMemoryVectorStore(backing) };
});
searchServiceContract("IndexedDB VectorStore (fake-indexeddb)", () => {
  const indexedDB = new IDBFactory();
  return { open: () => createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange }) };
});
