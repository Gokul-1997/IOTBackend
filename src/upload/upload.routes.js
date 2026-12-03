const express = require('express');
const multer = require('multer');
const auth = require('../middleware/auth.middleware');
const access = require('../middleware/access.middleware');
const role = require('../middleware/role.middleware');
const heavy = require('../middleware/heavy.middleware');
const media = require('../files/media.service');
const { UploadFile, UploadPicture } = require('./upload.controller');
const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: media.MAX_BYTES, files: 1, fields: 1, fieldSize: 20, parts: 2 },
  fileFilter: (_req, file, callback) => {
    if (!media.ALLOWED_MIME.has(file.mimetype)) return callback({ status: 400, message: 'Choose a JPEG, PNG or WebP image', code: 'IMAGE_TYPE_NOT_SUPPORTED' });
    callback(null, true);
  }
}).single('file');

const company = (req, _res, next) => {
  try { media.requireCompany(req.user); next(); } catch (error) { next(error); }
};
const receive = (fields = 'Upload one image in the file field') => (req, res, next) => upload(req, res, error => {
  if (!error) return next();
  if (error instanceof multer.MulterError) return next({
    status: 400,
    code: error.code === 'LIMIT_FILE_SIZE' ? 'IMAGE_TOO_LARGE' : 'INVALID_IMAGE_UPLOAD',
    message: error.code === 'LIMIT_FILE_SIZE' ? 'Image must be 5 MB or smaller' : fields
  });
  next(error);
});

// Authentication, company ownership, grants and bounded admission run before
// multer allocates a file buffer. The body cannot choose another tenant.
router.post('/', auth, company, access.any('page:machines:create', 'page:machines:edit'), heavy, receive('Upload one image in the file field and one plant_id field'), UploadFile);

/* An operator's photo (3 Dec 2026, the user: "operator photo needs to be in
   the software"): whoever may add or edit operators. */
router.post('/operators', auth, company, access.any('page:operators:create', 'page:operators:edit'), heavy, receive(), UploadPicture('operators'));

/* The company's own picture, shown in every page's header for its people
   (3 Dec 2026, the user: "profile picture of the customer company"): its
   company admin. */
router.post('/company', auth, company, role(['COMPANY_ADMIN', 'ADMIN']), heavy, receive(), UploadPicture('company'));

module.exports = router;
