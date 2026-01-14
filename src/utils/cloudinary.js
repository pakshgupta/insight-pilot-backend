import fs from "fs";
import cloudinary from "../config/cloudinaryConfig.js";

const uploadOnCloudinary = async (filePath, folder) => {
  try {
    if (!filePath) {
      console.log("File path not found");
      return null;
    }
    const result = await cloudinary.uploader.upload(filePath, {
      resource_type: "auto",
    });
    // Delete the local file after upload
    fs.unlinkSync(filePath);
    return result;
  } catch (error) {
    fs.unlinkSync(filePath);
    // Handle error (you might want to log it or rethrow it)
    return null;
  }
};

export default uploadOnCloudinary;
