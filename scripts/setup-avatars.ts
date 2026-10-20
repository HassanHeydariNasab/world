import { HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { createAvatarStorage } from '../src/avatars.ts';
const storage = createAvatarStorage();
if (!storage) throw new Error('Configure S3_ENDPOINT and S3 credentials first');
try {
  try {
    await storage.client.send(new HeadBucketCommand({ Bucket: storage.bucket }));
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404)
      throw error;
    await storage.client.send(new CreateBucketCommand({ Bucket: storage.bucket }));
  }
  console.log('Avatar bucket is ready (private).');
} finally {
  storage.client.destroy();
}
