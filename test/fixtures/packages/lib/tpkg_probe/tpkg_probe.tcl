package provide tpkg_probe 1.0
namespace eval tpkg_probe {
  proc impl {args} {
    set a [lindex $args 0]
    switch -- $a {
      -alpha - -beta {return}
      alpha - beta - delta {return}
      get {
        set b [lindex $args 1]
        switch -- $b {
          x - y {return}
          z {
            set c [lindex $args 2]
            if {$c eq ""} {return}
            error "bad subcommand \"$c\": must be deep1 or deep2"
          }
          default {error "bad subcommand \"$b\": must be x, y, or z"}
        }
      }
      default {error "bad option \"$a\": must be -alpha, -beta, alpha, beta, get, or delta"}
    }
  }
  proc impl2 {args} {error "bad subcommand \"[lindex $args 0]\": must be one, two, or three"}
  proc impl3 {args} {error "unknown or ambiguous subcommand \"[lindex $args 0]\": must be red, green, or blue"}
  proc impl4 {args} {error "unknown subcommand \"[lindex $args 0]\": must be left or right"}
  proc impl5 {args} {error "bad thing \"[lindex $args 0]\": should be one of -fast, slow, medium"}
}
interp alias {} cmd_option {} ::tpkg_probe::impl
interp alias {} cmd_bad_sub {} ::tpkg_probe::impl2
interp alias {} cmd_ambig {} ::tpkg_probe::impl3
interp alias {} cmd_unknown {} ::tpkg_probe::impl4
interp alias {} cmd_oneof {} ::tpkg_probe::impl5
