import { withTransaction, type PrismaClient, type TransactionClient } from '@intelliflow/db';
import type { TransactionPort } from '@intelliflow/application';
import type { RepositoryTransaction } from '@intelliflow/domain';

/**
 * Prisma-backed {@link TransactionPort}.
 *
 * Wraps `@intelliflow/db`'s `withTransaction` so the application layer can open
 * a real database transaction without importing the DB package directly. The
 * Prisma `TransactionClient` is handed to the caller as an opaque
 * {@link RepositoryTransaction}; the Prisma repository adapters cast it back.
 *
 * Pass the client the repositories use, so writes inside a transaction keep that client's
 * extensions (such as the API's request scope). Without one it uses the shared client.
 */
export class PrismaTransactionManager implements TransactionPort {
  constructor(private readonly client?: PrismaClient) {}

  async run<T>(work: (tx: RepositoryTransaction) => Promise<T>): Promise<T> {
    const inTransaction = (tx: TransactionClient) => work(tx as unknown as RepositoryTransaction);
    return this.client ? this.client.$transaction(inTransaction) : withTransaction(inTransaction);
  }
}
