# Which image runs is decided by the promotion workflow, never by an apply here.
# The provider checks that ids are UUIDs, also when it is mocked.
mock_provider "railway" {
  mock_resource "railway_project" {
    defaults = { id = "00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "railway_environment" {
    defaults = { id = "00000000-0000-0000-0000-000000000002" }
  }
  mock_resource "railway_service" {
    defaults = { id = "00000000-0000-0000-0000-000000000003" }
  }
}

variables {
  project_name    = "test"
  environment     = "production"
  shared_env_vars = {}
  services = {
    api = {
      image    = "registry.example.invalid/api:old"
      replicas = 1
      memory   = "512Mi"
      cpu      = "0.5"
      env_vars = {}
    }
  }
}

run "a_new_service_starts_with_its_image" {
  assert {
    condition     = railway_service.services["api"].source_image == "registry.example.invalid/api:old"
    error_message = "A new service must be created with the configured image."
  }
}

run "another_image_changes_nothing_that_runs" {
  command = plan

  variables {
    services = {
      api = {
        image    = "registry.example.invalid/api:other"
        replicas = 1
        memory   = "512Mi"
        cpu      = "0.5"
        env_vars = {}
      }
    }
  }

  assert {
    condition     = railway_service.services["api"].source_image == "registry.example.invalid/api:old"
    error_message = "An apply would replace the image that is running."
  }
}
