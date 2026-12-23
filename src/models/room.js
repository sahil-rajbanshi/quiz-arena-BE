import mongoose from 'mongoose';
import { questionSchema } from './quiz.js';

const { Schema } = mongoose;

const playerSchema = new Schema(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    username: {
      type: String,
      required: true,
    },
    score: {
      type: Number,
      default: 0,
      min: 0,
    },
    connected: {
      type: Boolean,
      default: true,
    },
    joinedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false },
);

const roomSchema = new Schema(
  {
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      match: /^[A-Z0-9]{6}$/,
    },
    host: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    quiz: {
      type: Schema.Types.ObjectId,
      ref: 'Quiz',
      required: true,
    },
    // Denormalized so previews and history keep working if the quiz is deleted.
    quizTitle: {
      type: String,
      required: true,
      maxlength: 100,
    },
    status: {
      type: String,
      enum: ['lobby', 'active', 'finished', 'cancelled', 'expired'],
      default: 'lobby',
    },

    invite: {
      token: {
        type: String,
        select: false,
      },
      expiresAt: Date,
      createdAt: Date,
    },

    settings: {
      maxPlayers: {
        type: Number,
        default: 20,
        min: 1,
        max: 100,
      },
      interludeSec: {
        type: Number,
        default: 5,
        min: 0,
        max: 60,
      },
      inviteTtlMin: {
        type: Number,
        default: 30,
        min: 5,
        max: 1440,
      },
      hostPlays: {
        type: Boolean,
        default: false,
      },
      roomTimeLimitMin: {
        type: Number,
        default: null,
        min: 1,
        max: 525600,
      },
    },

    // Persistent rooms stay usable until the host stops/deletes them or
    // roomExpiresAt is reached. They are not closed by stale-lobby sweeps.
    persistent: {
      type: Boolean,
      default: false,
    },
    roomExpiresAt: {
      type: Date,
      default: null,
    },
    roomExpiredAt: {
      type: Date,
      default: null,
    },
    expiredFromStatus: {
      type: String,
      enum: ['lobby', 'active', 'finished', null],
      default: null,
    },

    players: {
      type: [playerSchema],
      default: [],
    },

    // Snapshot taken when the game starts. Never expose this before question:end.
    questions: {
      type: [questionSchema],
      select: false,
    },

    currentQuestion: {
      index: {
        type: Number,
        default: -1,
      },
      startedAt: Date,
      endsAt: Date,
      closed: {
        type: Boolean,
        default: false,
      },
    },

    currentRoundId: { type: Schema.Types.ObjectId, default: null },
    startedAt: Date,
    finishedAt: Date,
    statsAppliedAt: {
      type: Date,
      default: null,
    },

    // TTL cleanup. Kept later than invite expiry for as long as the room is useful.
    expiresAt: Date,
  },
  { timestamps: true },
);

roomSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
roomSchema.index({ 'players.user': 1, status: 1, finishedAt: -1 });
roomSchema.index({ quiz: 1, status: 1 });
roomSchema.index({ status: 1, updatedAt: 1 });
roomSchema.index({ status: 1, statsAppliedAt: 1 });
roomSchema.index({ persistent: 1, status: 1, roomExpiresAt: 1 });

export const Room = mongoose.model('Room', roomSchema);
export default Room;
