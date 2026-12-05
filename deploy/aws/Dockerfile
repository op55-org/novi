# syntax=docker/dockerfile:1
#
# Novi's image with Amazon RDS's certificate authorities added, so the
# connection to the application database can verify the server it reaches.
# Build the main image first (deploy/Dockerfile), then:
#
#   docker build -f deploy/aws/Dockerfile --build-arg NOVI_IMAGE=novi -t novi-aws deploy/aws
#
ARG NOVI_IMAGE=novi
FROM ${NOVI_IMAGE}
# The bundle for every commercial AWS Region, as Amazon RDS documents it
# under "Using SSL/TLS to encrypt a connection to a DB instance".
ADD --chown=node:node --chmod=444 \
  https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
  /app/certs/rds-global-bundle.pem
