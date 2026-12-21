# Remote state - DISABLED until a human creates the state bucket.
#
# Until then, validate offline with:
#   terraform init -backend=false
#   terraform validate
#
# To enable (once, before the first real plan):
#   1. Create a private, versioned, encrypted S3 bucket in ca-central-1, e.g.
#        aws s3api create-bucket --bucket <acct>-haulage-tfstate --region ca-central-1 \
#          --create-bucket-configuration LocationConstraint=ca-central-1
#        aws s3api put-bucket-versioning --bucket <acct>-haulage-tfstate \
#          --versioning-configuration Status=Enabled
#        aws s3api put-public-access-block --bucket <acct>-haulage-tfstate \
#          --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
#   2. Uncomment the block below, replace the bucket name, and run `terraform init`.
#      use_lockfile = S3-native state locking (Terraform >= 1.10), no DynamoDB table needed.
#
# terraform {
#   backend "s3" {
#     bucket       = "<acct>-haulage-tfstate"
#     key          = "haulage/production/terraform.tfstate"
#     region       = "ca-central-1"
#     encrypt      = true
#     use_lockfile = true
#   }
# }
