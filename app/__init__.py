import time

# 코드를 읽기 시작한 시각. 읽는 몇 초 사이에 파일이 바뀌어도 '다시 시작 필요'(server_stale)로 알아채려고 맨 먼저 적는다
LOADED_AT = time.time()
