import mongoose from "mongoose";

export const connectDB = async () => {
  try {
    await mongoose
      .connect(process.env.MONGO_URI, {
        dbName: `${process.env.DATABASE}`,
      })
      .then((c) => console.log(`MongoDB connected ${c.connection.host}`))
      .catch((error) => console.error("Something went wrong!", error));
  } catch (error) {
    console.error("MongoDB connection failed", error);
    process.exit(1);
  }
};
