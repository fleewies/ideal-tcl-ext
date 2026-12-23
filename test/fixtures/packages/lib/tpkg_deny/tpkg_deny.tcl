package provide tpkg_deny 1.0
namespace eval tpkg_deny {
  variable dir [file dirname [info script]]
  proc mark {what} {
    variable dir
    set ch [open [file join $dir called_$what.txt] w]
    close $ch
  }
  proc safe {args} {
    set a [lindex $args 0]
    if {$a eq "delete"} {mark sub_delete}
    if {$a in {get list}} {return}
    if {$a eq "delete"} {return}
    error "bad option \"$a\": must be get, list, or delete"
  }
  proc kill_it {args} {mark kill_it}
  proc destroy_it {args} {mark destroy_it}
}
interp alias {} safe_cmd {} ::tpkg_deny::safe
interp alias {} kill {} ::tpkg_deny::kill_it
interp alias {} destroy {} ::tpkg_deny::destroy_it
