import { Router } from 'express';
import authRoutes from './auth.js';
import userRoutes from './users.js';
import quizRoutes from './quizzes.js';
import roomRoutes from './rooms.js';

const router = Router();

router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/quizzes', quizRoutes);
router.use('/rooms', roomRoutes);

export default router;
