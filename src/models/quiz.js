import mongoose from 'mongoose';

const { Schema } = mongoose;

export const questionSchema = new Schema({
  text: {
    type: String,
    required: true,
    trim: true,
    maxlength: 300,
  },
  options: {
    type: [String],
    required: true,
    validate: [
      {
        validator: (options) =>
          Array.isArray(options) && options.length >= 2 && options.length <= 4,
        message: 'A question needs between 2 and 4 options',
      },
      {
        validator: (options) =>
          Array.isArray(options) &&
          options.every(
            (option) =>
              typeof option === 'string' && option.trim().length > 0 && option.length <= 200,
          ),
        message: 'Options must be non-empty strings of at most 200 characters',
      },
    ],
  },
  correctIndex: {
    type: Number,
    required: true,
    min: 0,
  },
  timeLimitSec: {
    type: Number,
    default: 20,
    min: 5,
    max: 120,
  },
  points: {
    type: Number,
    default: 1000,
    min: 1,
    max: 100000,
  },
});

const quizSchema = new Schema(
  {
    owner: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 500,
    },
    category: {
      type: String,
      trim: true,
      maxlength: 50,
    },
    tags: {
      type: [String],
      default: undefined,
      validate: [
        {
          validator: (tags) => !Array.isArray(tags) || tags.length <= 10,
          message: 'A quiz can have at most 10 tags',
        },
        {
          validator: (tags) =>
            !Array.isArray(tags) ||
            tags.every(
              (tag) => typeof tag === 'string' && tag.trim().length > 0 && tag.length <= 30,
            ),
          message: 'Tags must be non-empty strings of at most 30 characters',
        },
      ],
    },
    visibility: {
      type: String,
      enum: ['public', 'private'],
      default: 'private',
    },
    questions: {
      type: [questionSchema],
      required: true,
      validate: {
        validator: (questions) =>
          Array.isArray(questions) && questions.length >= 1 && questions.length <= 50,
        message: 'A quiz needs between 1 and 50 questions',
      },
    },
    timesPlayed: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  { timestamps: true },
);

quizSchema.pre('validate', function validateQuestions(next) {
  if (Array.isArray(this.questions)) {
    this.questions.forEach((question, index) => {
      if (Array.isArray(question.options)) {
        question.options = question.options.map((option) =>
          typeof option === 'string' ? option.trim() : option,
        );
      }
      if (
        Number.isInteger(question.correctIndex) &&
        Array.isArray(question.options) &&
        question.correctIndex >= question.options.length
      ) {
        this.invalidate(
          `questions.${index}.correctIndex`,
          'correctIndex must point at one of the options',
          question.correctIndex,
        );
      }
    });
  }
  next();
});

quizSchema.index({ visibility: 1, category: 1, createdAt: -1 });
quizSchema.index({ visibility: 1, createdAt: -1, _id: -1 });
quizSchema.index({ owner: 1, createdAt: -1, _id: -1 });
quizSchema.index({ title: 'text', tags: 'text' });

export const Quiz = mongoose.model('Quiz', quizSchema);
export default Quiz;
