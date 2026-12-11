import { db } from './index.ts';
import { webAccounts } from './schema.ts';

export async function getOrCreateWebAccount(uid: string, email: string) {
  try {
    const result = await db
      .insert(webAccounts)
      .values({ uid, email })
      .onConflictDoUpdate({
        target: webAccounts.uid,
        set: { email, updatedAt: new Date() },
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Database web account upsert failed:', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}
