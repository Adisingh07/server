import express from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebase-admin';

export const feedActionRouter = express.Router();

const MAX_POSTS_PER_BATCH = 100; // 3 writes per post => max 300 writes (well under Firestore's 500 limit)
const SEEN_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

/**
 * POST /api/feed-actions/mark-seen
 * Body: { userId: string, postIds: string[] }
 *
 * Moves feed seen-tracking off the Next.js server action queue.
 * - Direct userId payload (matching existing C:\server routes).
 * - Uses `batch.set(..., { merge: true })` so we save the pre-check `getAll` reads (99%+ posts
 *   exist since deletions are soft-deleted for 30 days) and a single missing doc never fails the batch.
 * - Returns 400 on invalid input (clients must NOT fallback on 4xx).
 * - Returns 500 on unexpected backend/Firestore errors (clients MAY fallback on 5xx/unreachable).
 */
feedActionRouter.post('/mark-seen', async (req: express.Request, res: express.Response) => {
  const { userId, postIds } = req.body || {};

  if (typeof userId !== 'string' || !userId.trim()) {
    return res.status(400).json({ success: false, error: 'A valid userId is required.' });
  }

  if (!Array.isArray(postIds)) {
    return res.status(400).json({ success: false, error: 'postIds must be an array.' });
  }

  const trimmedUserId = userId.trim();
  const uniquePostIds = Array.from(
    new Set(
      postIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0 && !id.includes('/'))
    )
  ).slice(0, MAX_POSTS_PER_BATCH);

  if (uniquePostIds.length === 0) {
    return res.status(200).json({ success: true, count: 0 });
  }

  try {
    const batch = adminDb.batch();
    const now = new Date();
    const today = now.toISOString().split('T')[0];
    const expiresAt = new Date(now.getTime() + SEEN_TTL_MS);

    for (const postId of uniquePostIds) {
      const postRef = adminDb.collection('posts').doc(postId);
      const dailyViewRef = postRef.collection('dailyviews').doc(today);
      const seenPostRef = adminDb.collection('userSeenHistory').doc(trimmedUserId).collection('seen').doc(postId);

      batch.set(postRef, { viewCount: FieldValue.increment(1) }, { merge: true });
      batch.set(dailyViewRef, { viewCount: FieldValue.increment(1), date: today }, { merge: true });
      batch.set(seenPostRef, { postId, seenAt: now, expiresAt }, { merge: true });
    }

    await batch.commit();

    return res.status(200).json({
      success: true,
      count: uniquePostIds.length,
    });
  } catch (error) {
    console.error('[FeedActions] mark-seen error:', error);
    return res.status(500).json({ success: false, error: 'Failed to update seen status.' });
  }
});

/**
 * POST /api/feed-actions/check-likes
 * Body: { userId: string, postIds: string[] }
 *
 * Batched like-status check replacing per-card `getDoc(posts/{postId}/likes/{userId})`.
 * - Returns 400 on invalid input (clients must NOT fallback on 4xx).
 * - Returns 500 on unexpected backend/Firestore errors (clients MAY fallback on 5xx/unreachable).
 */
feedActionRouter.post('/check-likes', async (req: express.Request, res: express.Response) => {
  const { userId, postIds } = req.body || {};

  if (typeof userId !== 'string' || !userId.trim()) {
    return res.status(400).json({ success: false, error: 'A valid userId is required.' });
  }

  if (!Array.isArray(postIds)) {
    return res.status(400).json({ success: false, error: 'postIds must be an array.' });
  }

  const trimmedUserId = userId.trim();
  const uniquePostIds = Array.from(
    new Set(
      postIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0 && !id.includes('/'))
    )
  ).slice(0, MAX_POSTS_PER_BATCH);

  if (uniquePostIds.length === 0) {
    return res.status(200).json({ success: true, likedIds: [] });
  }

  try {
    const likeRefs = uniquePostIds.map((postId) =>
      adminDb.collection('posts').doc(postId).collection('likes').doc(trimmedUserId)
    );
    const snaps = await adminDb.getAll(...likeRefs);

    const likedIds: string[] = [];
    snaps.forEach((snap, idx) => {
      if (snap && snap.exists) {
        likedIds.push(uniquePostIds[idx]);
      }
    });

    return res.status(200).json({ success: true, likedIds });
  } catch (error) {
    console.error('[FeedActions] check-likes error:', error);
    return res.status(500).json({ success: false, error: 'Failed to check like status.' });
  }
});
