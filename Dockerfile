# Use a slim Node.js image
FROM node:20-slim

# Set working directory
WORKDIR /app

# Copy dependency files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy application source code
COPY . .

# Ensure storage files exist and are writable
RUN touch dogewo-last.json dogewo-meta.json && chmod 666 dogewo-last.json dogewo-meta.json

# Set default port
ENV PORT=8000

# Expose the health check port
EXPOSE $PORT

# Start the application
CMD ["npm", "start"]
