#import "lib.asm"
*=$1000
jsr init
lda screen,x
Draw(1,2)
rts
#if DEBUG
.const activeProfile = 1
#else
.const inactiveProfile = 1
#endif

.assert "testing",1,1
