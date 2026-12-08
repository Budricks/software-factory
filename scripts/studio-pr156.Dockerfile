# syntax=docker/dockerfile:1
FROM software-factory-job:latest
USER root
RUN install -d -o pwuser -g pwuser /app
USER pwuser
WORKDIR /app
COPY --chown=pwuser:pwuser . .
ENV NEXT_TELEMETRY_DISABLED=1 \
    ZEITGEBER=aus \
    TAGESABSCHLUSS_ZEITPLAN=aus \
    DATABASE_URL=file:/app/prisma/pr156-preview.db
RUN npm ci
RUN --network=none npm run build
ENTRYPOINT ["npm", "run", "start:demo", "--", "-p", "3000", "-H", "0.0.0.0"]
