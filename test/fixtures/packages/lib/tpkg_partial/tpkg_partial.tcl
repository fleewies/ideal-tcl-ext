package provide tpkg_partial 1.0
namespace eval tpkg_partial {
  proc ok {a {b 1}} {}
}
error "late_failure"
