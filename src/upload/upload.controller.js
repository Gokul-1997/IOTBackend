const media = require('../files/media.service');

const answer = (res, asset) => res.status(201).json({
  message: 'File uploaded successfully',
  fileUrl: asset.fileUrl,
  asset: { id: asset.id, filename: asset.filename, mime_type: asset.mime_type, size_bytes: asset.size_bytes }
});

exports.UploadFile = async (req, res, next) => {
  try {
    answer(res, await media.uploadMachineImage(req.user, req.file, req.body?.plant_id));
  } catch (error) { next(error); }
};

/** An operator's photo or the company's picture: saved now, put on its record when that is saved. */
exports.UploadPicture = kind => async (req, res, next) => {
  try {
    answer(res, await media.uploadPicture(req.user, req.file, kind));
  } catch (error) { next(error); }
};
