import { User } from '../models/user.js';
import { Session } from '../models/session.js';
import { ApiError } from '../utils/ApiError.js';
import {
  hashPassword,
  verifyPassword,
  verifyPasswordAgainstDummy,
  signAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  accessTokenTtlSeconds,
  refreshTokenExpiry,
} from '../utils/authTokens.js';
import { toPrivateUser } from '../serializers/user.js';

async function issueTokens(user, { userAgent } = {}) {
  const refreshToken = generateRefreshToken();
  const expiresAt = refreshTokenExpiry();

  await Session.create({
    user: user._id,
    tokenHash: hashRefreshToken(refreshToken),
    expiresAt,
    userAgent: userAgent?.slice(0, 300),
  });

  return {
    accessToken: signAccessToken(user),
    refreshToken,
    expiresIn: accessTokenTtlSeconds(),
    refreshTokenExpiresAt: expiresAt,
  };
}

function duplicateField(error) {
  if (error?.keyPattern) return Object.keys(error.keyPattern)[0];
  if (error?.keyValue) return Object.keys(error.keyValue)[0];
  return null;
}

export async function register({ username, email, password }, meta = {}) {
  const normalizedEmail = email.toLowerCase();

  const existing = await User.findOne({
    $or: [{ email: normalizedEmail }, { username }],
  }).select('email username');

  if (existing) {
    if (existing.email === normalizedEmail) {
      throw ApiError.conflict('EMAIL_TAKEN', 'This email is already registered');
    }
    throw ApiError.conflict('USERNAME_TAKEN', 'This username is already taken');
  }

  const passwordHash = await hashPassword(password);

  let user;
  try {
    user = await User.create({ username, email: normalizedEmail, passwordHash });
  } catch (error) {
    if (error?.code === 11000) {
      const field = duplicateField(error);
      if (field === 'email') {
        throw ApiError.conflict('EMAIL_TAKEN', 'This email is already registered');
      }
      throw ApiError.conflict('USERNAME_TAKEN', 'This username is already taken');
    }
    throw error;
  }

  return {
    user: toPrivateUser(user),
    ...(await issueTokens(user, meta)),
  };
}

export async function login({ email, password }, meta = {}) {
  const user = await User.findOne({ email: email.toLowerCase() }).select('+passwordHash');

  // Always spend the same bcrypt work, whether or not the account exists.
  const valid = user
    ? await verifyPassword(password, user.passwordHash)
    : await verifyPasswordAgainstDummy(password);

  if (!user || !valid) {
    throw ApiError.unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
  }

  return {
    user: toPrivateUser(user),
    ...(await issueTokens(user, meta)),
  };
}

/**
 * Rotate a refresh token. The old token is revoked atomically, so two
 * concurrent refreshes cannot both succeed. Presenting a token that was
 * already rotated is treated as theft and revokes every live session.
 */
export async function refresh({ refreshToken }, meta = {}) {
  const tokenHash = hashRefreshToken(refreshToken);
  const now = new Date();

  const claimed = await Session.findOneAndUpdate(
    { tokenHash, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { revokedAt: now } },
    { new: true },
  );

  if (!claimed) {
    const existing = await Session.findOne({ tokenHash });
    if (!existing) {
      throw ApiError.unauthorized('REFRESH_INVALID', 'Refresh token is invalid');
    }
    if (existing.revokedAt) {
      await Session.updateMany(
        { user: existing.user, revokedAt: null },
        { $set: { revokedAt: now } },
      );
      throw ApiError.unauthorized(
        'REFRESH_REUSED',
        'Refresh token was already used; all sessions have been revoked',
      );
    }
    throw ApiError.unauthorized('REFRESH_EXPIRED', 'Refresh token has expired');
  }

  const user = await User.findById(claimed.user);
  if (!user) {
    throw ApiError.unauthorized('REFRESH_INVALID', 'Refresh token is invalid');
  }

  const nextRefreshToken = generateRefreshToken();
  const nextHash = hashRefreshToken(nextRefreshToken);
  const expiresAt = refreshTokenExpiry();

  await Session.create({
    user: user._id,
    tokenHash: nextHash,
    expiresAt,
    userAgent: meta.userAgent?.slice(0, 300),
  });
  await Session.updateOne({ _id: claimed._id }, { $set: { replacedBy: nextHash } });

  return {
    accessToken: signAccessToken(user),
    refreshToken: nextRefreshToken,
    expiresIn: accessTokenTtlSeconds(),
    refreshTokenExpiresAt: expiresAt,
  };
}

export async function logout({ refreshToken }) {
  await Session.deleteOne({ tokenHash: hashRefreshToken(refreshToken) });
}
