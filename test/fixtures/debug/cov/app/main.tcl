# Coverage fixture: which files are recorded. Line numbers are used by src/test/unit/coverage.test.ts.
source [file join [file dirname [info script]] skipme.tcl]
source [file join [file dirname [info script]] ../lib/outside.tcl]
source [file join [file dirname [info script]] mine.tcl]
array set arr {x 1}
parray arr
puts done
