const express = require('express');
const router = express.Router();
const { register, login, getProfile } = require('../controllers/auth.controller');
const { authenticateToken } = require('../middlewares/auth.middleware');

// 公開路由
router.post('/register', register);
router.post('/login', login);

// 受保護路由
router.get('/me', authenticateToken, getProfile);

module.exports = router;

