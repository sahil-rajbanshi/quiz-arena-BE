import mongoose from 'mongoose';
import { CHAT_MESSAGE_MAX_LENGTH } from '../game/constants.js';

const { Schema } = mongoose;

const messageSchema = new Schema(
  {
    room: {
      type: Schema.Types.ObjectId,
      ref: 'Room',
      required: true,
    },
    sender: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    // Denormalized so chat history stays readable if a user later renames.
    username: {
      type: String,
      required: true,
    },
    isHost: {
      type: Boolean,
      default: false,
    },
    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: CHAT_MESSAGE_MAX_LENGTH,
    },
    // Synced with non-persistent room TTL; null on persistent rooms so
    // extending a room never prematurely deletes earlier messages.
    expiresAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

messageSchema.index({ room: 1, createdAt: -1, _id: -1 });
messageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Message = mongoose.model('Message', messageSchema);
export default Message;
