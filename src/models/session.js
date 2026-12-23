import mongoose from 'mongoose';

const { Schema } = mongoose;

/**
 * One document per refresh token. Rotating a token revokes the old document
 * instead of deleting it, so reuse of a stolen token can be detected. The TTL
 * index removes expired sessions automatically.
 */
const sessionSchema = new Schema(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    revokedAt: Date,
    replacedBy: String,
    userAgent: {
      type: String,
      maxlength: 300,
    },
  },
  { timestamps: true },
);

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Session = mongoose.model('Session', sessionSchema);
export default Session;
